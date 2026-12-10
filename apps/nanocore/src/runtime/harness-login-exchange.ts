import { isEntityId } from '@openkit/protocol';
import { asApiError } from '../api-errors.js';
import type { FsStore } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { OperationError } from '../operation-error.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { getVaultInjectionPlan } from '../storage/vault-native-codecs.js';
import { authenticateHarnessLoginRequest } from './harness-login-authority.js';
import { readHarnessLoginThread } from './harness-login-selection.js';
import type { NanoHostHarnessLoginHandler } from './nanohost-session-dispatch.js';
import type { ConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import {
  requireDeclarationGrant,
  requireDeclarationReference,
} from './worker-credential-authority.js';

/**
 * Composes governed Login access, completion and bounded native observations.
 * This factory installs no route or capability. Fresh replacement uses the existing governed operation.
 * @param input Actual Core, operation, transport and configured placement owners.
 * @returns An uninstalled private handler that acknowledges completion only after receipt and affinity.
 */
export function createHarnessLoginExchange(input: {
  readonly operations: OperationInvocationDependencies & {
    readonly coreDb: CoreDb;
    readonly store: FsStore;
    readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  };
  readonly gateway: WorkerControlGateway;
  readonly runtime: ConfiguredWorkerLifecycleRuntime;
}): NanoHostHarnessLoginHandler {
  const dependencies = input.operations;
  const unavailable = () =>
    new OperationError('worker_login_unavailable', 'Native Login lifecycle is unavailable.', 409);

  return async (request, physical) => {
    try {
      const authenticated = await authenticateHarnessLoginRequest({
        coreDb: dependencies.coreDb,
        gateway: input.gateway,
        physical,
        request,
      });
      const { context, environmentPackage, request: command } = authenticated;
      const currentCheck = async () => authenticated.recheck();
      if (command.kind === 'complete') {
        await input.runtime.completeHarnessLogin(
          context,
          command.receiptId,
          command.materialGeneration,
          request.signal,
          currentCheck
        );
        authenticated.recheck();
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      }
      // The private body selects neither a declaration nor a Vault family.
      const declarations = environmentPackage.credentials.declarations.filter(
        (declaration) =>
          declaration.visibility === 'runtime-token' && declaration.consumer === 'codex-login'
      );
      const declaration = declarations.length === 1 ? declarations[0] : undefined;
      if (!declaration) throw unavailable();
      const grant = requireDeclarationGrant(dependencies.coreDb, declaration);
      const reference = requireDeclarationReference(dependencies.coreDb, grant);
      const referenceId = reference.referenceId;
      if (!isEntityId('vault', referenceId)) throw unavailable();
      const planId = `plan_${environmentPackage.snapshotId}_${declaration.id}`;
      const plan = getVaultInjectionPlan(dependencies.coreDb, planId);
      if (
        !plan ||
        plan.packageSnapshotId !== environmentPackage.snapshotId ||
        plan.grantId !== grant.grantId ||
        plan.injectionVisibility !== 'runtime-token'
      )
        throw unavailable();

      const readThread = () => {
        const db = dependencies.repositoryWorkspaceDb(context.workspaceId);
        try {
          return readHarnessLoginThread(db, context.threadId);
        } finally {
          db.sqlite.close();
        }
      };
      if (command.kind === 'observe') {
        const accountId = reference.login?.accountId;
        if (!accountId || command.materialGeneration !== reference.currentVersion)
          throw unavailable();
        const recheckObservation = () => {
          request.signal.throwIfAborted();
          authenticated.recheck();
          const completed = input.runtime.readCompletedHarnessLoginSupply(context);
          if (
            completed.receiptId !== command.receiptId ||
            completed.materialGeneration !== command.materialGeneration ||
            readThread().login?.referenceId !== referenceId
          )
            throw unavailable();
        };
        recheckObservation();
        const observedAt = new Date().toISOString();
        await getControlStoreWorkerClient().vault(
          dependencies.coreDb,
          'reference-login-observe',
          {
            context,
            referenceId,
            grantId: grant.grantId,
            planId,
            receiptId: command.receiptId,
            materialGeneration: command.materialGeneration,
            accountId,
            now: () => observedAt,
            observations: {
              ...command.observation,
              observedAt,
              bindingId: context.agentSessionRuntimeBindingId,
              materialGeneration: command.materialGeneration,
            },
          },
          recheckObservation
        );
        recheckObservation();
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      }

      throw new OperationError(
        'worker_login_unavailable',
        'Native Login access requires current Vault Policy authority (B-5).',
        503
      );
    } catch (error) {
      // Never publish decoder values, provider failures, account identities or private causes.
      const response = asApiError(
        'Native Login lifecycle is unavailable. Inspect the original effect before retrying.',
        error instanceof OperationError ? error.code : 'worker_login_unavailable',
        error instanceof OperationError ? error.status : 409
      );
      response.headers.set('cache-control', 'no-store');
      return response;
    }
  };
}
