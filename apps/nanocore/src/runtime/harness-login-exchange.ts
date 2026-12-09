import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isEntityId } from '@openkit/protocol';
import { asApiError } from '../api-errors.js';
import type { FsStore } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type { HarnessLoginReplacement } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { nextNativeThreadLogin } from '../storage/native-thread-login.js';
import { getVaultInjectionPlan } from '../storage/vault-native-codecs.js';
import { hasCurrentHarnessLoginExhaustion } from '../vault/login-selection.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { authenticateHarnessLoginRequest } from './harness-login-authority.js';
import {
  assertPreparedHarnessLoginThread,
  readHarnessLoginPredecessor,
  readHarnessLoginThread,
} from './harness-login-selection.js';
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
  const dependencies = { ...input.operations, turnExecutor: input.runtime.turnExecutor };
  const invoke = createOperationEngine(
    createVaultOperationImplementations(dependencies),
    dependencies
  );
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
      let checkSelection: (() => void) | undefined;
      const currentCheck = async () => {
        authenticated.recheck();
        checkSelection?.();
      };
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

      const refreshing = command.reason === 'refresh';
      const selection = refreshing ? null : input.runtime.readHarnessLoginSelection(context);
      if (
        !refreshing &&
        (!selection ||
          selection.grantId !== grant.grantId ||
          selection.referenceId !== referenceId ||
          selection.materialGeneration !== reference.currentVersion)
      )
        throw unavailable();
      const materialVersion = selection?.materialGeneration ?? reference.currentVersion;
      const preferenceSkip = selection?.preferenceSkip;
      const requestId = randomUUID();
      const receiptId = refreshing
        ? `receipt_${requestId}`
        : `receipt_${environmentPackage.snapshotId}_${declaration.id}`;
      const refresh = refreshing
        ? Object.freeze({
            previousReceiptId: input.runtime.readCompletedHarnessLoginSupply(context).receiptId,
            receiptId,
            context,
          })
        : undefined;
      const thread = readThread();
      if (selection) assertPreparedHarnessLoginThread(thread, selection);
      const previous = thread.login;
      const expectedReferenceId = previous?.referenceId ?? null;
      if (expectedReferenceId !== null && !isEntityId('vault', expectedReferenceId))
        throw unavailable();
      // Correlate only the actual carried resume, never an arbitrary prior Login receipt.
      const readReplacement = (previousReceiptId?: string) => {
        if (refreshing || expectedReferenceId !== null) return undefined;
        const nativeResume = input.runtime.readHarnessLoginNativeResume(context);
        if (!nativeResume) return undefined;
        if (selection?.departure && nativeResume.locator !== selection.departure.agentSessionId)
          throw unavailable();
        const db = dependencies.repositoryWorkspaceDb(context.workspaceId);
        try {
          const result = readHarnessLoginPredecessor(
            dependencies.coreDb,
            db,
            environmentPackage,
            nativeResume,
            previousReceiptId
          );
          if (!previous || previous.referenceId !== null) throw unavailable();
          const replacement: HarnessLoginReplacement = Object.freeze({
            context,
            nativeResume,
            previousReceiptId: result.predecessor.receiptId,
            clearedLogin: structuredClone(previous),
          });
          return { replacement, predecessorReferenceId: result.predecessor.referenceId };
        } finally {
          db.sqlite.close();
        }
      };
      const predecessor = readReplacement();
      const replacement = predecessor?.replacement;
      const continuedReferenceId = selection?.departure?.preLogin.referenceId ?? undefined;
      if (continuedReferenceId && predecessor?.predecessorReferenceId !== continuedReferenceId)
        throw unavailable();
      // Same-family refresh never establishes new affinity or claims cross-account continuation.
      if (
        (refreshing || expectedReferenceId !== null) &&
        expectedReferenceId !== reference.referenceId
      )
        throw unavailable();
      let affinityPublished = false;
      checkSelection = () => {
        // The retained package selects one reviewed grant. Refuse its known exhausted
        // generation before entering governed material use, without looking for another grant.
        const latest = requireDeclarationReference(
          dependencies.coreDb,
          requireDeclarationGrant(dependencies.coreDb, declaration)
        );
        if (
          latest.referenceId !== referenceId ||
          hasCurrentHarnessLoginExhaustion(
            latest.login?.observations ?? undefined,
            latest.currentVersion
          )
        )
          throw unavailable();
        const currentThread = readThread();
        const current = currentThread.login;
        if (selection && !affinityPublished)
          assertPreparedHarnessLoginThread(currentThread, selection);
        if (
          replacement &&
          (!isDeepStrictEqual(readReplacement(replacement.previousReceiptId), predecessor) ||
            !isDeepStrictEqual(
              current,
              affinityPublished
                ? { ...replacement.clearedLogin, referenceId }
                : replacement.clearedLogin
            ))
        )
          throw unavailable();
        if (
          (current?.referenceId ?? null) !==
          (affinityPublished ? reference.referenceId : expectedReferenceId)
        )
          throw unavailable();
        // Initial selection checks re-entry before access; same-family refresh leaves affinity intact.
        if (!refreshing)
          nextNativeThreadLogin(
            current ?? undefined,
            reference.referenceId,
            new Date().toISOString(),
            continuedReferenceId
          );
      };
      await currentCheck();
      const access = await input.runtime.acquireHarnessLogin(
        context,
        request.signal,
        currentCheck,
        async (signal) => {
          if (
            replacement &&
            preferenceSkip &&
            (preferenceSkip.selectedGrantId !== grant.grantId ||
              preferenceSkip.preferredGrantId === grant.grantId ||
              preferenceSkip.requirementId !== declaration.requirementId)
          )
            throw unavailable();
          await invoke(
            replacement ? 'vault.binding-replace' : 'vault.binding-deliver',
            {
              workspaceId: context.workspaceId,
              bindingThreadId: context.threadId,
              planId,
              ...(replacement
                ? { expectedReceiptId: replacement.previousReceiptId }
                : { receiptId }),
              materialVersion,
              requestId,
            },
            {
              kind: 'worker',
              actor: environmentPackage.scope.triggerActor,
              lineage: {
                workspaceId: context.workspaceId,
                threadId: context.threadId,
                turnId: context.turnId,
                agentSessionId: context.agentSessionId,
                packageSnapshotId: context.packageSnapshotId,
              },
              requestId,
              bindings: { workspaceId: context.workspaceId, requestId },
              signal,
              recheckEntry: currentCheck,
              ...(refresh ? { harnessLoginRefresh: refresh } : {}),
              ...(replacement ? { harnessLoginReplacement: replacement } : {}),
              ...(replacement && preferenceSkip
                ? { harnessLoginPreferenceSkip: preferenceSkip }
                : {}),
            }
          );
        },
        async (effect, signal) => {
          signal.throwIfAborted();
          authenticated.recheck();
          if (
            effect.receiptId !== receiptId ||
            effect.materialGeneration !== materialVersion + 1 ||
            effect.accountId !== reference.login?.accountId
          )
            throw unavailable();
          if (refreshing) {
            await currentCheck();
            return;
          }
          const loginBinding = effect.loginBinding;
          const policyProof = loginBinding?.policyProof;
          if (
            replacement
              ? !loginBinding ||
                !policyProof ||
                !isDeepStrictEqual(loginBinding.replacement, replacement)
              : loginBinding !== undefined
          )
            throw unavailable();
          const workspaceDb = dependencies.repositoryWorkspaceDb(context.workspaceId);
          try {
            const record = {
              context,
              referenceId,
              grantId: grant.grantId,
              planId,
              receiptId: effect.receiptId,
              materialGeneration: effect.materialGeneration,
              accountId: effect.accountId,
              expectedReferenceId,
              ...(replacement && loginBinding && policyProof
                ? { replacement, loginBinding: { ...loginBinding, policyProof } }
                : {}),
              now: () => new Date().toISOString(),
            };
            const beforeSubmit = async () => {
              signal.throwIfAborted();
              await currentCheck();
            };
            const client = getControlStoreWorkerClient();
            if (replacement)
              await client.activateHarnessLoginWithPolicyBorrow(
                dependencies.coreDb,
                workspaceDb,
                record,
                beforeSubmit
              );
            else await client.vault(workspaceDb, 'thread-login-activate', record, beforeSubmit);
            affinityPublished = true;
            signal.throwIfAborted();
            authenticated.recheck();
          } finally {
            workspaceDb.sqlite.close();
          }
        },
        refresh
      );
      authenticated.recheck();
      return Response.json(access, { headers: { 'cache-control': 'no-store' } });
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
