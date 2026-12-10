import type {
  BootReadinessSnapshot,
  JsonOperationId,
  OperationalReadiness,
  OperationInput,
  OperationOutput,
} from '@openkit/app-api-schemas';
import type {
  PortOutcome,
  PortReadBackKey,
  PortRefusal,
  PortResult,
  PortScope,
} from '@openkit/protocol';
import type { createDiagnosticsSnapshot } from './diagnostics/snapshot.js';
import type {
  AssistantOperationInvocationContext,
  InternalOperationDefinition,
  OperationInvocationContext,
} from './operation-contract.js';
import type { registerRemoteMcpRoutes } from './remote-mcp-routes.js';

/** Closed refusal codes returned by P20 `EntryPort`. */
export type EntryRefusalCode =
  | 'unauthenticated'
  | 'access_denied'
  | 'unsupported_operation'
  | 'invalid_request'
  | 'work_dispatch_from_read_forbidden'
  | 'route_group_unavailable'
  | 'storage_unavailable'
  | 'convergence_removed'
  | 'not_found';

/** Public operation catalog entry surfaced by `EntryPort.discoverOperations`. */
export interface EntryOperationSummary {
  readonly id: JsonOperationId;
  readonly binding: string;
  readonly scopeKind: string;
  readonly mutating: boolean;
}

/** Folded stateless `Work` mode entry (`chat`, `task`, or `goal`) using unified `EntryPort` admission. */
export type EntrySubmitWorkInput =
  | {
      readonly mode: 'chat';
      readonly input: OperationInput<'conversation.submit'>;
      readonly context: OperationInvocationContext;
      readonly readOnlySurface?: boolean;
    }
  | {
      readonly mode: 'task';
      readonly input: OperationInput<'task.start'>;
      readonly context: OperationInvocationContext;
      readonly readOnlySurface?: boolean;
    }
  | {
      readonly mode: 'goal';
      readonly input: OperationInput<'goal.create'>;
      readonly context: OperationInvocationContext;
      readonly readOnlySurface?: boolean;
    };

/** Union output of folded `Work` mode submission. */
export type EntrySubmitWorkResult =
  | { readonly mode: 'chat'; readonly result: OperationOutput<'conversation.submit'> }
  | { readonly mode: 'task'; readonly result: OperationOutput<'task.start'> }
  | { readonly mode: 'goal'; readonly result: OperationOutput<'goal.create'> };

/** Combined serving health, operational readiness, and redacted diagnostics observation. */
export interface EntryHealthAndDiagnostics {
  readonly servingAlive: true;
  readonly readiness: OperationalReadiness;
  readonly diagnostics?: ReturnType<typeof createDiagnosticsSnapshot>;
}

/**
 * P20 Entry public port (`apps/nanocore/src/operation-invocation.ts`).
 * Owns transport-neutral operation admission, folded stateless `Work` mode entry (`chat`, `task`, `goal`),
 * single `/mcp` surface registration, and serving-health vs operational-readiness separation.
 */
export interface EntryPort {
  discoverOperations(): PortResult<readonly EntryOperationSummary[], EntryRefusalCode>;

  invokeOperation<K extends JsonOperationId>(input: {
    readonly id: K;
    readonly value: unknown;
    readonly context: OperationInvocationContext;
    readonly requestId?: string;
    readonly readOnlySurface?: boolean;
  }): Promise<PortOutcome<OperationOutput<K>, EntryRefusalCode>>;

  invokeInternalOperation(input: {
    readonly id: string;
    readonly value: unknown;
    readonly context: AssistantOperationInvocationContext | OperationInvocationContext;
    readonly requestId?: string;
  }): Promise<PortOutcome<unknown, EntryRefusalCode>>;

  submitWork(
    input: EntrySubmitWorkInput
  ): Promise<PortOutcome<EntrySubmitWorkResult, EntryRefusalCode>>;

  registerMcpEndpoint(
    input: Pick<
      Parameters<typeof registerRemoteMcpRoutes>[0],
      'app' | 'getBootReadiness' | 'exposureAvailable'
    >
  ): PortResult<{ readonly path: '/mcp' }, EntryRefusalCode>;

  observeReadinessAndDiagnostics(input: {
    readonly boot: BootReadinessSnapshot;
    readonly diagnosticsInput?: Parameters<typeof createDiagnosticsSnapshot>[0];
    readonly now?: () => number;
    readonly signal?: AbortSignal;
  }): Promise<PortOutcome<EntryHealthAndDiagnostics, EntryRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P20 `EntryPort`. */
export interface EntryPortDependencies {
  listOperations(): readonly EntryOperationSummary[];
  isMutatingOperation(id: JsonOperationId): boolean;
  invokePublic<K extends JsonOperationId>(
    id: K,
    value: unknown,
    context: OperationInvocationContext
  ): Promise<OperationOutput<K>>;
  invokeInternal?: (
    id: string,
    value: unknown,
    context: AssistantOperationInvocationContext | OperationInvocationContext
  ) => Promise<unknown>;
  registerMcp(
    input: Pick<
      Parameters<typeof registerRemoteMcpRoutes>[0],
      'app' | 'getBootReadiness' | 'exposureAvailable'
    >
  ): void;
  observeReadiness(
    boot: BootReadinessSnapshot,
    now?: () => number,
    signal?: AbortSignal
  ): Promise<OperationalReadiness>;
  createDiagnostics(
    input: Parameters<typeof createDiagnosticsSnapshot>[0]
  ): ReturnType<typeof createDiagnosticsSnapshot>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: EntryRefusalCode;
    readonly message: string;
  };
}

/** Internal helper descriptor type check when binding custom internal operation maps. */
export type EntryInternalDefinitionMap = Readonly<Record<string, InternalOperationDefinition>>;

function makeEntryRefusal(
  code: EntryRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<EntryRefusalCode> {
  return {
    code,
    message,
    owner: 'entry',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeEntryReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string
): PortReadBackKey {
  return {
    owner: 'entry',
    scope,
    operation,
    requestId,
  };
}

function inferScopeFromInput(value: unknown): PortScope {
  if (
    typeof value === 'object' &&
    value !== null &&
    'workspaceId' in value &&
    typeof (value as { readonly workspaceId?: unknown }).workspaceId === 'string' &&
    (value as { readonly workspaceId: string }).workspaceId.length > 0
  ) {
    return {
      kind: 'workspace',
      workspaceId: (value as { readonly workspaceId: string }).workspaceId,
    };
  }
  return { kind: 'server' };
}

/** Binds P20 `EntryPort` to `createOperationEngine`, `registerRemoteMcpRoutes`, and readiness/diagnostics owners. */
export function bindEntryPort(dependencies: EntryPortDependencies): EntryPort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>
  ): Promise<PortOutcome<T, EntryRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeEntryReadBackKey(scope, operation, requestId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeEntryRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  const port: EntryPort = {
    discoverOperations() {
      return { ok: true, value: dependencies.listOperations() };
    },

    async invokeOperation({ id, value, context, requestId, readOnlySurface }) {
      if (readOnlySurface && dependencies.isMutatingOperation(id)) {
        return {
          status: 'refused-before-post',
          refusal: makeEntryRefusal(
            'work_dispatch_from_read_forbidden',
            `Read-only entry surface cannot dispatch mutating operation ${id}.`,
            requestId
          ),
        };
      }
      return settle(inferScopeFromInput(value), id, requestId ?? id, () =>
        dependencies.invokePublic(id, value, context)
      );
    },

    async invokeInternalOperation({ id, value, context, requestId }) {
      if (!dependencies.invokeInternal) {
        return {
          status: 'refused-before-post',
          refusal: makeEntryRefusal(
            'unsupported_operation',
            'No internal operation binding is configured on this EntryPort instance.',
            requestId
          ),
        };
      }
      const invoke = dependencies.invokeInternal;
      return settle(inferScopeFromInput(value), `internal:${id}`, requestId ?? id, () =>
        invoke(id, value, context)
      );
    },

    async submitWork(work) {
      if (work.readOnlySurface) {
        return {
          status: 'refused-before-post',
          refusal: makeEntryRefusal(
            'work_dispatch_from_read_forbidden',
            'Work submission is forbidden from a read-only request or inspection surface.'
          ),
        };
      }
      if (work.mode === 'chat') {
        const outcome = await port.invokeOperation({
          id: 'conversation.submit',
          value: work.input,
          context: work.context,
          requestId: work.input.requestId,
        });
        return outcome.status === 'committed'
          ? { status: 'committed', value: { mode: 'chat', result: outcome.value } }
          : outcome;
      }
      if (work.mode === 'task') {
        const outcome = await port.invokeOperation({
          id: 'task.start',
          value: work.input,
          context: work.context,
          requestId: work.input.requestId,
        });
        return outcome.status === 'committed'
          ? { status: 'committed', value: { mode: 'task', result: outcome.value } }
          : outcome;
      }
      const outcome = await port.invokeOperation({
        id: 'goal.create',
        value: work.input,
        context: work.context,
        requestId: work.input.requestId,
      });
      return outcome.status === 'committed'
        ? { status: 'committed', value: { mode: 'goal', result: outcome.value } }
        : outcome;
    },

    registerMcpEndpoint(input) {
      try {
        dependencies.registerMcp(input);
        return { ok: true, value: { path: '/mcp' } };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return {
          ok: false,
          refusal: makeEntryRefusal(classified.code, classified.message),
        };
      }
    },

    observeReadinessAndDiagnostics({ boot, diagnosticsInput, now, signal }) {
      return settle({ kind: 'server' }, 'entry.observeReadiness', 'readiness', async () => {
        const readiness = await dependencies.observeReadiness(boot, now, signal);
        const diagnostics = diagnosticsInput
          ? dependencies.createDiagnostics(diagnosticsInput)
          : undefined;
        return {
          servingAlive: true as const,
          readiness,
          ...(diagnostics !== undefined ? { diagnostics } : {}),
        };
      });
    },
  };

  return port;
}
