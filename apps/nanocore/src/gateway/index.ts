import {
  finishCapabilityCall,
  recordUsage,
  startCapabilityCall,
} from '../capability/usage-ledger.js';
import {
  executeGatewayPlan,
  GatewayAttemptFailure,
  LogicalModelRoutesExhaustedError,
  planLogicalModelAsync,
} from '../llm/gateway-execution.js';
import { OperationError } from '../operation-error.js';
import {
  MCP_RESULT_TOO_LARGE_MESSAGE,
  type WorkerMcpGateway,
  WorkerMcpGatewayCallError,
} from '../runtime/worker-mcp-gateway.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { WorkspaceDb } from '../storage/db.js';
import { bindGatewayPort, type GatewayPort, type GatewayRefusalCode } from './gateway-port.js';

export * from './gateway-port.js';

/** Composition wiring inputs for NanoCore's production P11 `GatewayPort`. */
export interface ProductionGatewayPortOptions {
  readonly mcpGateway: WorkerMcpGateway;
  readonly openWorkspaceDb: (workspaceId: string) => WorkspaceDb;
}

function classifyGatewayError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: GatewayRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'ledger_conflict',
      message: error.message,
    };
  }
  if (error instanceof WorkerMcpGatewayCallError) {
    if (error.upstreamEffect === 'unknown') {
      return {
        status: 'unknown-after-post',
        code: 'mcp_unavailable',
        message: error.message,
      };
    }
    if (error.cancelled) {
      return { status: 'refused-before-post', code: 'cancelled', message: error.message };
    }
    if (error.message === MCP_RESULT_TOO_LARGE_MESSAGE || error.refusedResultBytes !== undefined) {
      return {
        status: 'refused-before-post',
        code: 'mcp_result_too_large',
        message: error.message,
      };
    }
    if (error.status === 403) {
      return { status: 'refused-before-post', code: 'mcp_denied', message: error.message };
    }
    return { status: 'refused-before-post', code: 'mcp_unavailable', message: error.message };
  }
  if (error instanceof LogicalModelRoutesExhaustedError) {
    return {
      status: 'refused-before-post',
      code: 'logical_model_unavailable',
      message: error.message,
    };
  }
  if (error instanceof GatewayAttemptFailure) {
    if (!error.failure.settled) {
      return {
        status: 'unknown-after-post',
        code: 'logical_model_unavailable',
        message: error.message,
      };
    }
    switch (error.failure.kind) {
      case 'rate_limited':
        return { status: 'refused-before-post', code: 'rate_limited', message: error.message };
      case 'quota_exhausted':
        return { status: 'refused-before-post', code: 'quota_exhausted', message: error.message };
      case 'auth_rejected':
        return { status: 'refused-before-post', code: 'auth_rejected', message: error.message };
      case 'cancelled':
        return { status: 'refused-before-post', code: 'cancelled', message: error.message };
      default:
        return {
          status: 'refused-before-post',
          code: 'logical_model_unavailable',
          message: error.message,
        };
    }
  }
  if (error instanceof OperationError && error.code === 'unsupported_gateway_feature') {
    return {
      status: 'refused-before-post',
      code: 'unsupported_gateway_feature',
      message: error.message,
    };
  }
  return {
    status: 'refused-before-post',
    code: 'logical_model_unavailable',
    message: error instanceof Error ? error.message : 'Gateway execution failed.',
  };
}

/** Creates the production P11 `GatewayPort` bound to `executeGatewayPlan`, `WorkerMcpGateway`, and usage ledger. */
export function createProductionGatewayPort(options: ProductionGatewayPortOptions): GatewayPort {
  return bindGatewayPort({
    planModel: (model, requiredCapabilities, eligible) =>
      planLogicalModelAsync(model, requiredCapabilities, eligible),
    executePlan: (input) => executeGatewayPlan(input),
    listMcpTools: (server) => options.mcpGateway.listTools(server),
    callMcpTool: (input) => options.mcpGateway.callTool(input),
    startCall: (input) => {
      const workspaceDb = options.openWorkspaceDb(input.workspaceId);
      return startCapabilityCall({ ...input, workspaceDb });
    },
    recordUsage: (workspaceId, input) => {
      const workspaceDb = options.openWorkspaceDb(workspaceId);
      return recordUsage({ ...input, workspaceDb });
    },
    finishCall: (workspaceId, input) => {
      const workspaceDb = options.openWorkspaceDb(workspaceId);
      return finishCapabilityCall({ ...input, workspaceDb });
    },
    classifyFailure: classifyGatewayError,
  });
}
