import type { OperationInvocationDependencies } from '../operation-composition.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { TurnStartValidationError } from '../runtime/orchestrator.js';
import {
  assertCurrentWorkspaceSources,
  assertSupportedWorkspaceSourceInputs,
  assertWorkspaceSourcePolicy,
  WORKSPACE_REPOSITORY_RECOVERY,
} from '../runtime/workspace-source-admission.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import { createWorkspaceRepositoryOperations } from '../workspace/repository-supply.js';
import { readSupportedAgentSetupFeatures, resolveAgentSetup } from './setup-resolver.js';
import { bindSupplyPort, type SupplyPort, type SupplyRefusalCode } from './supply-port.js';

/** Composition wiring inputs for NanoCore's production P13 `SupplyPort`. */
export interface ProductionSupplyPortOptions {
  readonly operationDependencies: OperationInvocationDependencies;
}

function classifySupplyError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: SupplyRefusalCode;
  readonly message: string;
  readonly safeRecoveryAction?: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'runtime_unavailable',
      message: error.message,
    };
  }
  if (error instanceof TurnStartValidationError) {
    const msg = error.message;
    const code: SupplyRefusalCode = msg.includes('constraints are not supported')
      ? 'source_constraints_unsupported'
      : msg.includes('changed before dispatch')
        ? 'source_revision_drift'
        : 'source_policy_unproved';
    return {
      status: 'refused-before-post',
      code,
      message: msg,
      safeRecoveryAction: WORKSPACE_REPOSITORY_RECOVERY,
    };
  }
  if (error instanceof OperationError) {
    if (error.code === WORKSPACE_ACCESS_DENIED.code || error.status === 403) {
      return { status: 'refused-before-post', code: 'access_denied', message: error.message };
    }
    if (error.code === 'config_revision_conflict') {
      return { status: 'refused-before-post', code: 'revision_conflict', message: error.message };
    }
    if (error.code === 'workspace_repository_policy_blocked') {
      return {
        status: 'refused-before-post',
        code: 'source_policy_unproved',
        message: error.message,
      };
    }
    if (error.code === 'workspace_repository_invalid') {
      return { status: 'refused-before-post', code: 'repository_invalid', message: error.message };
    }
    if (error.code === 'runtime_unavailable') {
      return { status: 'refused-before-post', code: 'runtime_unavailable', message: error.message };
    }
  }
  return {
    status: 'refused-before-post',
    code: 'invalid_agent_setup',
    message: error instanceof Error ? error.message : 'Supply operation failed.',
  };
}

/** Creates the production P13 `SupplyPort` bound to `resolveAgentSetup`, source admission, and repository supply. */
export function createProductionSupplyPort(options: ProductionSupplyPortOptions): SupplyPort {
  const repositoryOperations = createWorkspaceRepositoryOperations(options.operationDependencies);
  const coreDb = options.operationDependencies.coreDb;

  return bindSupplyPort({
    resolveAgentSetup,
    readSupportedFeatures: readSupportedAgentSetupFeatures,
    assertSupportedSourceInputs: assertSupportedWorkspaceSourceInputs,
    assertSourcePolicy: (current, workspaceId, threadId) =>
      assertWorkspaceSourcePolicy(current, workspaceId, threadId, coreDb),
    assertCurrentSources: (environmentPackage, readCurrent) =>
      assertCurrentWorkspaceSources(environmentPackage, readCurrent, coreDb),
    readRepositorySupply: (workspaceId, context) => repositoryOperations.read(workspaceId, context),
    configureRepositorySupply: (input, context) =>
      repositoryOperations.operations['workspace.repository-supply'](
        {
          workspaceId: input.workspaceId,
          url: input.url,
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          expectedRevision: input.expectedRevision,
        },
        context
      ),
    classifyFailure: classifySupplyError,
  });
}
