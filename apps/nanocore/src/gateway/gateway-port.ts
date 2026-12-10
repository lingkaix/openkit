import type { PortOutcome, PortReadBackKey, PortRefusal, PortScope } from '@openkit/protocol';
import type {
  FinishCapabilityCallInput,
  RecordUsageInput,
  StartCapabilityCallInput,
  StartedCapabilityCall,
} from '../capability/usage-ledger.js';
import type {
  GatewayAttemptContext,
  GatewayClock,
  GatewaySelection,
} from '../llm/gateway-execution.js';
import type { ResolvedLogicalModel, ResolvedLogicalModelRoute } from '../llm/logical-models.js';
import type {
  WorkerMcpGateway,
  WorkerMcpGatewayServerInput,
  WorkerMcpLiveTools,
} from '../runtime/worker-mcp-gateway.js';

/** Closed refusal codes returned by P11 `GatewayPort`. */
export type GatewayRefusalCode =
  | 'unadmitted_effect_forbidden'
  | 'blind_replay_forbidden'
  | 'logical_model_unavailable'
  | 'unsupported_gateway_feature'
  | 'mcp_denied'
  | 'mcp_result_too_large'
  | 'mcp_unavailable'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'auth_rejected'
  | 'cancelled'
  | 'ledger_conflict';

/** Redacted logical route selection summary concealing private provider profile and slot identities. */
export interface GatewaySafeRouteSelection {
  readonly routeIndex: number;
  readonly selected: boolean;
  readonly reason: string;
}

/** Input to execute an admitted Gateway model plan with call-id loss boundary tracking. */
export interface GatewayExecutePlanInput<T> {
  readonly scope: PortScope;
  readonly requestId: string;
  readonly callId: string;
  readonly admitted: boolean;
  readonly priorCallState?: 'none' | 'refused-before-post' | 'unknown-after-post';
  readonly selections:
    | readonly GatewaySelection[]
    | ((
        context: Pick<GatewayAttemptContext, 'signal' | 'deadline'>
      ) => Promise<readonly GatewaySelection[]>);
  readonly autoFailover: boolean;
  readonly singleAttempt?: true;
  readonly signal: AbortSignal;
  readonly attempt: (selection: GatewaySelection, context: GatewayAttemptContext) => Promise<T>;
  readonly quotaRecoveryEligible?: (
    selection: GatewaySelection,
    context: Pick<GatewayAttemptContext, 'signal' | 'deadline'>
  ) => Promise<boolean>;
  readonly recoverSettledQuota?: (
    selection: GatewaySelection,
    context: Pick<GatewayAttemptContext, 'signal' | 'deadline'>
  ) => Promise<boolean>;
  readonly clock?: GatewayClock;
}

/** MCP tool invocation result type returned by `WorkerMcpGateway.callTool`. */
export type GatewayMcpCallResult = Awaited<ReturnType<WorkerMcpGateway['callTool']>>;

/**
 * P11 Gateway public port (`apps/nanocore/src/gateway/index.ts`).
 * Owns logical-model planning and execution, MCP tool discovery and invocation,
 * single-contact unknown-loss boundaries with `callId`, and `CapabilityCall`/`UsageRecord` accounting.
 */
export interface GatewayPort {
  planLogicalModel(input: {
    readonly scope: PortScope;
    readonly requestId: string;
    readonly model: Pick<ResolvedLogicalModel, 'autoFailover' | 'routes'>;
    readonly requiredCapabilities: readonly string[];
    readonly eligible: (
      route: ResolvedLogicalModelRoute,
      required: readonly string[],
      selections: readonly GatewaySelection[]
    ) => Promise<boolean>;
  }): Promise<PortOutcome<readonly GatewaySafeRouteSelection[], GatewayRefusalCode>>;

  executeModelPlan<T>(
    input: GatewayExecutePlanInput<T>
  ): Promise<PortOutcome<T, GatewayRefusalCode>>;

  discoverMcpTools(input: {
    readonly scope: PortScope;
    readonly requestId: string;
    readonly server: WorkerMcpGatewayServerInput;
  }): Promise<PortOutcome<WorkerMcpLiveTools, GatewayRefusalCode>>;

  invokeMcpTool(input: {
    readonly scope: PortScope;
    readonly requestId: string;
    readonly callId: string;
    readonly admitted: boolean;
    readonly priorCallState?: 'none' | 'refused-before-post' | 'unknown-after-post';
    readonly server: WorkerMcpGatewayServerInput;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
  }): Promise<PortOutcome<GatewayMcpCallResult, GatewayRefusalCode>>;

  startCapabilityCall(
    input: Omit<StartCapabilityCallInput, 'workspaceDb'>
  ): Promise<PortOutcome<StartedCapabilityCall, GatewayRefusalCode>>;

  recordCapabilityUsage(
    input: Omit<RecordUsageInput, 'workspaceDb'> & { readonly workspaceId: string }
  ): Promise<PortOutcome<readonly string[], GatewayRefusalCode>>;

  finishCapabilityCall(
    input: Omit<FinishCapabilityCallInput, 'workspaceDb'> & { readonly workspaceId: string }
  ): Promise<PortOutcome<{ readonly settled: true }, GatewayRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P11 `GatewayPort`. */
export interface GatewayPortDependencies {
  planModel(
    model: Pick<ResolvedLogicalModel, 'autoFailover' | 'routes'>,
    requiredCapabilities: readonly string[],
    eligible: (
      route: ResolvedLogicalModelRoute,
      required: readonly string[],
      selections: readonly GatewaySelection[]
    ) => Promise<boolean>
  ): Promise<readonly GatewaySelection[]>;
  executePlan<T>(
    input: Omit<
      GatewayExecutePlanInput<T>,
      'scope' | 'requestId' | 'callId' | 'admitted' | 'priorCallState'
    >
  ): Promise<T>;
  listMcpTools(server: WorkerMcpGatewayServerInput): Promise<WorkerMcpLiveTools>;
  callMcpTool(
    input: WorkerMcpGatewayServerInput & {
      readonly toolName: string;
      readonly arguments: Record<string, unknown>;
    }
  ): Promise<GatewayMcpCallResult>;
  startCall(input: Omit<StartCapabilityCallInput, 'workspaceDb'>): Promise<StartedCapabilityCall>;
  recordUsage(
    workspaceId: string,
    input: Omit<RecordUsageInput, 'workspaceDb'>
  ): Promise<readonly string[]>;
  finishCall(
    workspaceId: string,
    input: Omit<FinishCapabilityCallInput, 'workspaceDb'>
  ): Promise<void>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: GatewayRefusalCode;
    readonly message: string;
  };
}

function makeGatewayRefusal(
  code: GatewayRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<GatewayRefusalCode> {
  return {
    code,
    message,
    owner: 'gateway',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeGatewayReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string,
  callId?: string
): PortReadBackKey {
  return {
    owner: 'gateway',
    scope,
    operation,
    requestId,
    ...(callId !== undefined ? { correlationId: callId } : {}),
  };
}

/** Binds P11 `GatewayPort` to `executeGatewayPlan`, `WorkerMcpGateway`, and capability-usage ledger owners. */
export function bindGatewayPort(dependencies: GatewayPortDependencies): GatewayPort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>,
    callId?: string
  ): Promise<PortOutcome<T, GatewayRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeGatewayReadBackKey(scope, operation, requestId, callId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeGatewayRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    planLogicalModel({ scope, requestId, model, requiredCapabilities, eligible }) {
      return settle(scope, 'gateway.planLogicalModel', requestId, async () => {
        const selections = await dependencies.planModel(model, requiredCapabilities, eligible);
        return selections.map((selection, routeIndex) => ({
          routeIndex,
          selected: selection.selected,
          reason: selection.reason,
        }));
      });
    },

    async executeModelPlan<T>(input: GatewayExecutePlanInput<T>) {
      if (!input.admitted) {
        return {
          status: 'refused-before-post',
          refusal: makeGatewayRefusal(
            'unadmitted_effect_forbidden',
            'Gateway model execution requires current Policy and CapabilityCall admission.',
            input.requestId
          ),
        };
      }
      if (input.priorCallState === 'unknown-after-post') {
        return {
          status: 'refused-before-post',
          refusal: makeGatewayRefusal(
            'blind_replay_forbidden',
            'Cannot replay a Gateway model call whose prior attempt is unknown-after-post.',
            input.requestId
          ),
        };
      }
      const { scope, requestId, callId, admitted: _a, priorCallState: _p, ...planInput } = input;
      return settle(
        scope,
        'gateway.executeModelPlan',
        requestId,
        () => dependencies.executePlan(planInput),
        callId
      );
    },

    discoverMcpTools({ scope, requestId, server }) {
      return settle(scope, 'gateway.discoverMcpTools', requestId, () =>
        dependencies.listMcpTools(server)
      );
    },

    async invokeMcpTool(input) {
      if (!input.admitted) {
        return {
          status: 'refused-before-post',
          refusal: makeGatewayRefusal(
            'unadmitted_effect_forbidden',
            'MCP tool execution requires Policy and single-claim approval admission.',
            input.requestId
          ),
        };
      }
      if (input.priorCallState === 'unknown-after-post') {
        return {
          status: 'refused-before-post',
          refusal: makeGatewayRefusal(
            'blind_replay_forbidden',
            'Cannot replay an MCP tool call after an unknown upstream acknowledgement.',
            input.requestId
          ),
        };
      }
      return settle(
        input.scope,
        `gateway.mcp.${input.toolName}`,
        input.requestId,
        () =>
          dependencies.callMcpTool({
            ...input.server,
            toolName: input.toolName,
            arguments: input.arguments,
          }),
        input.callId
      );
    },

    startCapabilityCall(input) {
      return settle(
        { kind: 'workspace', workspaceId: input.workspaceId },
        'gateway.startCapabilityCall',
        input.requestId ?? input.operation,
        () => dependencies.startCall(input)
      );
    },

    recordCapabilityUsage({ workspaceId, ...usageInput }) {
      return settle(
        { kind: 'workspace', workspaceId },
        'gateway.recordCapabilityUsage',
        usageInput.call.id,
        () => dependencies.recordUsage(workspaceId, usageInput),
        usageInput.call.id
      );
    },

    finishCapabilityCall({ workspaceId, ...finishInput }) {
      return settle(
        { kind: 'workspace', workspaceId },
        'gateway.finishCapabilityCall',
        finishInput.callId,
        async () => {
          await dependencies.finishCall(workspaceId, finishInput);
          return { settled: true as const };
        },
        finishInput.callId
      );
    },
  };
}
