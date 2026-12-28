import type { WORKER_ENVIRONMENT_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { DeploymentAdminRequiredError } from '../policy/operation-authorizer.js';
import {
  WorkerImageSettlementConflict,
  WorkerImageSettlementDeferred,
} from '../runtime/execution-step-journal.js';
import { WorkerStorageBindingError } from '../runtime/worker-storage-bindings.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { WorkerEnvironmentActivation } from './worker-environment-activation.js';
import {
  WorkerEnvironmentOperationError,
  type WorkerEnvironmentOperations,
} from './worker-environment-operations.js';
import type { WorkerEnvironmentPreparation } from './worker-environment-preparation.js';

/** Joins public definitions to the off-Main retained-storage, preparation, and activation owners. */
export function createWorkerEnvironmentOperationImplementations(dependencies: {
  readonly operations: WorkerEnvironmentOperations | null;
  readonly preparation?: Pick<WorkerEnvironmentPreparation, 'accept' | 'recover'> | null;
  readonly activation?: Pick<WorkerEnvironmentActivation, 'activate'> | null;
}) {
  /** Classifies only known owner refusals; unknown exceptions retain the shared error boundary. */
  async function run<T>(owner: (() => T | Promise<T>) | undefined): Promise<T> {
    if (!owner) {
      throw new OperationError(
        'worker_environment_unavailable',
        'Worker environment operations are not configured.',
        503
      );
    }
    try {
      return await owner();
    } catch (error) {
      if (error instanceof DeploymentAdminRequiredError) {
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403,
          { cause: error }
        );
      }
      if (
        error instanceof IdempotencyKeyConflictError ||
        error instanceof WorkerImageSettlementDeferred
      ) {
        throw new OperationError(error.code, error.message, error.status, { cause: error });
      }
      if (error instanceof StorageOperationRefusalError) {
        const status =
          error.code === 'forbidden' || error.code === 'workspace_access_denied'
            ? 403
            : error.code === 'invalid_request'
              ? 400
              : error.code === 'not_found'
                ? 404
                : 409;
        throw new OperationError(error.code, error.message, status, { cause: error });
      }
      if (error instanceof WorkerImageSettlementConflict) {
        throw new OperationError(
          'nanohost_image_settlement_conflict',
          error.message,
          error.status,
          {
            cause: error,
          }
        );
      }
      if (error instanceof WorkerEnvironmentOperationError) {
        const status =
          error.code === 'workspace_access_denied'
            ? 403
            : error.code === 'invalid_request'
              ? 400
              : error.code === 'unavailable'
                ? 503
                : error.code === 'not_found'
                  ? 404
                  : 409;
        throw new OperationError(error.code, error.message, status, { cause: error });
      }
      if (error instanceof WorkerStorageBindingError) {
        throw new OperationError(
          error.code,
          error.message,
          error.code === 'not_found' ? 404 : error.code === 'authorization_denied' ? 403 : 409,
          { cause: error }
        );
      }
      throw error;
    }
  }

  return {
    'worker-environment.list': (input, context) => {
      const { workspaceId, ...request } = input;
      return run(
        dependencies.operations
          ? () =>
              dependencies.operations!.list(
                {
                  actor: publicOperationActor(context),
                  caller: context.caller,
                  workspaceId,
                  signal: context.signal,
                },
                request
              )
          : undefined
      );
    },
    'worker-environment.select': (input, context) => {
      const { workspaceId, ...request } = input;
      return run(
        dependencies.operations
          ? () =>
              dependencies.operations!.select(
                {
                  actor: publicOperationActor(context),
                  caller: context.caller,
                  workspaceId,
                  signal: context.signal,
                },
                request
              )
          : undefined
      );
    },
    'worker-environment.status': (input, context) =>
      run(
        dependencies.operations
          ? () =>
              dependencies.operations!.status(
                {
                  actor: publicOperationActor(context),
                  caller: context.caller,
                  workspaceId: input.workspaceId,
                  signal: context.signal,
                },
                input
              )
          : undefined
      ),
    'worker-environment.purge': (input, context) => {
      const { workspaceId, ...request } = input;
      return run(
        dependencies.operations
          ? () =>
              dependencies.operations!.purge(
                {
                  actor: publicOperationActor(context),
                  caller: context.caller,
                  workspaceId,
                  signal: context.signal,
                },
                request
              )
          : undefined
      );
    },
    'worker-environment.prepare': (input, context) =>
      run(
        dependencies.preparation
          ? () =>
              dependencies.preparation!.accept(
                {
                  actor: publicOperationActor(context),
                  caller: context.caller,
                  signal: context.signal,
                },
                { ...input, replaceNow: input.replaceNow ?? null, mode: 'prepare' }
              )
          : undefined
      ),
    'worker-environment.recover': (input, context) =>
      run(
        dependencies.preparation
          ? () =>
              dependencies.preparation!.recover(
                {
                  actor: publicOperationActor(context),
                  caller: context.caller,
                  signal: context.signal,
                },
                { ...input, mode: 'recover' }
              )
          : undefined
      ),
    'worker-environment.activate': (input, context) =>
      run(
        dependencies.activation
          ? () =>
              dependencies.activation!.activate(
                {
                  actor: publicOperationActor(context),
                  actorRef: context.actorRef,
                  caller: context.caller,
                  signal: context.signal,
                },
                input
              )
          : undefined
      ),
  } satisfies FamilyImplementations<typeof WORKER_ENVIRONMENT_OPERATION_DEFINITIONS>;
}
