import { isDeepStrictEqual } from 'node:util';
import type {
  OperationDefinition,
  OperationId,
  OperationMutationTarget,
  OperationTarget,
} from '@openkit/app-api-schemas';
import { OPERATION_DEFINITIONS, operationUsesBootstrapSecret } from '@openkit/app-api-schemas';
import { HTTPException } from 'hono/http-exception';
import { accessTokenActor, getOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { readBootstrapAuthority } from './auth/administrator-delegation.js';
import { auditAuthenticationFromActor } from './auth/audit-attribution.js';
import { resolveWorkspaceAuthoritySnapshot } from './auth/identity-port.js';
import {
  authorizedWorkspaceSet,
  authorizeWorkspace,
  currentWorkerLineageWorkspaceAuthority,
  currentWorkspaceAuthority,
  DeploymentAdminRequiredError,
  evaluateProductAuthorization,
  hasWorkspaceDeletionRetryAuthority,
  isCanonicalUserOperationAuthorized,
  isCurrentDeploymentAdministrator,
  permitsEntry,
  requireThreadAudience,
} from './auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { readAutomationOperationLineage } from './automation-operations.js';
import { assertScopeAdmitted } from './bootstrap/readiness.js';
import { finishCapabilityCall, startCapabilityCall } from './capability/usage-ledger.js';
import { normalizeCapabilityRequestId } from './capability/usage-ledger-native.js';
import {
  coordinatorOperationBindings,
  resolveCoordinatorWorkspaceCandidates,
} from './goal-operation-implementations.js';
import type { AutomationStore } from './lib/automation-store.js';
import { type FsStore, quickChatWorkspaceIdForUser } from './lib/store.js';
import type {
  AdmittedOperationContext,
  AdmittedOperationScope,
  AssistantOperationInvocationContext,
  InternalOperationDefinition,
  OperationInvocationContext,
} from './operation-contract.js';
import {
  isSqliteError,
  OperationError,
  TurnStartValidationError,
  WorkspaceCaptureAdmissionError,
} from './operation-error.js';
import { readPendingOperationLineage } from './pending-request-operations.js';
import { PolicyInterception } from './policy/interception.js';
import { requireSchedulerExecutionAttempt } from './runtime/execution-attempt-records.js';
import { readRecoveryOperationLineage } from './runtime/worker-recovery.js';
import { assertAgentWorkNotPaused } from './security/agent-work-pause.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import {
  type CoreDb,
  openWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from './storage/db.js';
import {
  enterWorkspaceMutationGate,
  isWorkspaceMutationGateClosed,
} from './storage/server-owner-bindings.js';
import { readTurnOperationLineage } from './turn-operation-implementations.js';
import {
  ensureUserQuickChatWorkspace,
  WorkspaceOwnerMembershipRemovedError,
} from './workspace-membership.js';
import { readInvitationOperationLineage } from './workspace-sharing-operations.js';

/** Existing admission owners and statically wired minimum-lineage readers; no family execution services. */
export interface OperationAdmissionDependencies {
  readonly coreDb: CoreDb | undefined;
  readonly dataRoot?: string | null;
  readonly store?: FsStore;
  readonly automationStore?: AutomationStore;
  readonly repositoryWorkspaceDb?: (workspaceId: string) => WorkspaceDb;
  readonly resolveWorkspaceTarget?: (
    workspaceId: string
  ) => import('./storage/core-write-entry.js').StorageDbTarget<'workspace'>;
  readonly readRuntimePolicy?: () => unknown;
  readonly runtimeConfigManager?: Pick<
    import('./config/runtime-config.js').RuntimeConfigManager,
    'current'
  >;
}

const canonicalOperationIdByDefinition = new WeakMap<OperationDefinition, OperationId>(
  (Object.entries(OPERATION_DEFINITIONS) as [OperationId, OperationDefinition][]).map(
    ([id, definition]) => [definition, id]
  )
);

/** Derives canonical operation identity by reference from OPERATION_DEFINITIONS; nonmembers return null. */
export function canonicalOperationIdForDefinition(
  definition: OperationDefinition
): OperationId | null {
  return canonicalOperationIdByDefinition.get(definition) ?? null;
}

/** E1 covers new Agent execution; reads, response recording, cancellation and Core-local administration stay available. */
const agentExecutionEntries: ReadonlySet<OperationDefinition> = new Set([
  OPERATION_DEFINITIONS['turn.start'],
  OPERATION_DEFINITIONS['task.start'],
  OPERATION_DEFINITIONS['conversation.submit'],
  OPERATION_DEFINITIONS['goal.create'],
  OPERATION_DEFINITIONS['administration.conversation-submit'],
  OPERATION_DEFINITIONS['automation.event-admit'],
  OPERATION_DEFINITIONS['knowledge.ask'],
  OPERATION_DEFINITIONS['knowledge.tell'],
  OPERATION_DEFINITIONS['knowledge.maintain'],
  OPERATION_DEFINITIONS['memory.ask'],
  OPERATION_DEFINITIONS['memory.tell'],
  OPERATION_DEFINITIONS['memory.maintain'],
  OPERATION_DEFINITIONS['knowledge.server.tell'],
  OPERATION_DEFINITIONS['knowledge.server.maintain'],
  OPERATION_DEFINITIONS['scheduler.retry'],
]);

const memoryClients = new Map<OperationDefinition, 'read' | 'create'>([
  [OPERATION_DEFINITIONS['memory.create'], 'create'],
  [OPERATION_DEFINITIONS['memory.read'], 'read'],
  [OPERATION_DEFINITIONS['memory.list'], 'read'],
  [OPERATION_DEFINITIONS['memory.source.read'], 'read'],
  [OPERATION_DEFINITIONS['memory.source.list'], 'read'],
]);

/** Uniform scope refusal reveals neither child content nor credential details. */
function denied(cause?: unknown): OperationError {
  return new OperationError('workspace_access_denied', 'Workspace access denied.', 403, { cause });
}
/** Reports only an already-authorized target whose new mutation was not admitted. */
function frozenWorkspace(workspaceId: string, captureActive = false): OperationError {
  if (captureActive) return new WorkspaceCaptureAdmissionError(workspaceId);
  return new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409, {
    details: {
      workspaceId,
      operation: 'capture',
      retryable: true,
      blockers: [
        { kind: 'publication', reason: 'frozen', reference: { workspaceId }, actions: [] },
      ],
    },
  });
}

/** Exhaustive strategy failure also rejects corrupted or unknown required discriminants at runtime. */
function unknownStrategy(strategy: never): never {
  void strategy;
  throw denied();
}
/** Only a parsed declared selector is read; field presence grants no authority. */
function selector(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || !value) throw denied();
  return value;
}

/** Trusted entry bindings are explicit, independent of schema shape and eligibility. */
function bindOperationInput(
  value: unknown,
  context: OperationInvocationContext,
  definition: OperationDefinition
): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const input = value as Record<string, unknown>;
  for (const field of [
    'actor',
    'userId',
    'triggerActor',
    'entryScope',
    'launchId',
    'packageSnapshotId',
  ]) {
    if (Object.hasOwn(input, field))
      throw new OperationError(
        'bound_input_conflict',
        'Caller cannot supply trusted invocation identity.',
        403
      );
  }
  if (context.kind === 'public' || context.kind === 'bootstrap') return input;
  const { identity, bindings } =
    context.kind === 'coordinator'
      ? coordinatorOperationBindings(context, definition)
      : {
          identity: {
            workspaceId: context.lineage.workspaceId,
            threadId: context.lineage.threadId,
            turnId: context.lineage.turnId,
            requestId: context.requestId,
          },
          bindings: context.bindings,
        };
  for (const [field, bound] of Object.entries(identity)) {
    if (Object.hasOwn(input, field) && input[field] !== bound)
      throw new OperationError(
        'bound_input_conflict',
        'Caller input conflicts with bound identity.',
        403
      );
  }
  const args = { ...input };
  if (context.kind === 'worker' && !Object.hasOwn(bindings, 'requestId')) delete args.requestId;
  return { ...args, ...bindings };
}

/** Validates complete logical input before request-store selection or native admission; only declared field names may be published. */
export function parseOperationInput(
  definition: OperationDefinition,
  value: unknown,
  entry: OperationInvocationContext
): Record<string, unknown> {
  const parsed = definition.inputSchema.safeParse(bindOperationInput(value, entry, definition));
  if (!parsed.success) {
    const fields = Object.keys(definition.inputSchema.shape).filter((field) =>
      parsed.error.issues.some((issue) => issue.path[0] === field)
    );
    throw new OperationError(
      definition.invalidInputCode ?? 'invalid_request',
      'Invalid operation input.',
      400,
      fields.length ? { details: { fields } } : {}
    );
  }
  return parsed.data as Record<string, unknown>;
}

/** Awaits required provisioning while preserving primary admission, audience order and effect fences for owned entries. */
export async function admitOperation(
  definition: OperationDefinition,
  value: unknown,
  entry: OperationInvocationContext,
  dependencies: OperationAdmissionDependencies
) {
  const bootstrap = operationUsesBootstrapSecret(definition);
  if ((entry.kind === 'bootstrap') !== bootstrap)
    throw new OperationError('core.auth.unauthenticated', 'Authentication required.', 401);
  const input = parseOperationInput(definition, value, entry);
  if (entry.kind === 'bootstrap')
    return { input, context: entry, release: undefined, assertExposureAvailable: undefined };
  const credential =
    entry.kind === 'coordinator'
      ? 'coordinator'
      : entry.kind === 'worker'
        ? 'worker-package'
        : entry.actor.kind === 'local'
          ? 'local-user'
          : entry.actor.kind === 'session'
            ? 'user-session'
            : entry.actor.tokenScope === 'server-admin'
              ? 'deployment-administrator'
              : 'user-bearer';
  if (!(definition.credentials as readonly string[]).includes(credential)) {
    if (entry.kind === 'coordinator' && definition === OPERATION_DEFINITIONS['goal.intent.revise'])
      throw new OperationError(
        'coordinator_authority_denied',
        'Only a person may revise Goal intent.',
        403
      );
    if (definition.scope.kind === 'server')
      throw new OperationError(
        'deployment_admin_required',
        'Current deployment administrator authority is required.',
        403
      );
    throw denied();
  }
  const { coreDb, store } = dependencies;
  let token: ReturnType<typeof getOpenKitAccessTokenRecord> = null;
  let ceremony: ReturnType<typeof readBootstrapAuthority> | undefined;
  if (coreDb && entry.kind !== 'worker' && entry.actor.kind === 'token' && entry.actor.tokenId) {
    try {
      token = getOpenKitAccessTokenRecord(coreDb, entry.actor.tokenId);
      if (definition === OPERATION_DEFINITIONS['nanohost.enroll'])
        ceremony = readBootstrapAuthority(coreDb, entry.actor);
    } catch (error) {
      // Binding selection reads the same Server authority as the later primary admission.
      if (definition.scope.kind === 'server' && (isSqliteError(error) || !coreDb.sqlite.open))
        throw new OperationError(
          'operation_storage_unavailable',
          'Operation authority storage is unavailable.',
          503,
          { cause: error }
        );
      throw error;
    }
  }
  if (
    coreDb &&
    entry.kind !== 'worker' &&
    entry.actor.kind === 'token' &&
    (!token || token.ownerUserId !== entry.actor.userId)
  )
    throw denied();
  // A fresh actor per invocation keeps nested notebook checks tied to this exact operation.
  const memory = memoryClients.get(definition);
  if (memory && entry.kind === 'public' && token?.scope === 'user' && token.principalRef)
    entry = {
      ...entry,
      delivery: 'model',
      actor: { ...entry.actor, selfMemoryAccess: memory },
    };
  const actorRef =
    entry.kind === 'worker'
      ? entry.actor
      : token
        ? accessTokenActor(token)
        : { kind: 'user' as const, id: entry.actor.userId };
  let scope: AdmittedOperationScope;
  let isCurrentUserAuthorized: (() => boolean) | undefined;
  // Initial admission and later checks await the same denied-call publication before refusing.
  const assertExposureAvailable = async () => {
    if (
      PolicyInterception.isExposureAvailable({
        coreDb: dependencies.coreDb,
        policy:
          dependencies.readRuntimePolicy?.() ??
          dependencies.runtimeConfigManager?.current().openKitConfig.policy?.mediation,
        exposure: definition.exposure,
      })
    )
      return;
    if (
      definition === OPERATION_DEFINITIONS['conversation.submit'] &&
      entry.kind === 'public' &&
      scope.kind === 'workspace' &&
      coreDb &&
      currentWorkspaceAuthority(
        coreDb,
        scope.workspaceId,
        actorRef,
        'llm.gateway.use',
        true,
        entry.actor
      )
    ) {
      const workspaceDb = openWorkspaceReadDb(coreDb.dataRoot, scope.workspaceId);
      try {
        const call = await startCapabilityCall({
          workspaceDb,
          workspaceId: scope.workspaceId,
          authorityActor: actorRef,
          authentication: auditAuthenticationFromActor(entry.actor),
          capabilityId: 'llm.gateway.use',
          family: 'llm',
          operation: 'conversation.submit',
          threadId: selector(input, 'threadId'),
          requestId: null,
          auditLineage: { commandRequestId: selector(input, 'requestId') },
          redactionClass: 'metadata-only',
          serviceRef: 'llm-gateway',
        });
        await finishCapabilityCall({
          workspaceDb,
          callId: call.id,
          status: 'denied',
          errorCode: 'route_group_unavailable',
        });
      } finally {
        workspaceDb.sqlite.close();
      }
    }
    throw new OperationError('route_group_unavailable', 'Resource is unavailable.', 403);
  };
  // Conversation refusal needs its authenticated owner before retaining denied inference evidence.
  if (definition !== OPERATION_DEFINITIONS['conversation.submit']) await assertExposureAvailable();
  let resolvedLineage: AdmittedOperationContext['resolvedLineage'];
  let mutationWorkspaceId: string | undefined;
  switch (definition.scope.kind) {
    case 'user': {
      if (entry.kind !== 'public' || !coreDb) throw denied();
      const { actor } = entry;
      isCurrentUserAuthorized = () =>
        isCanonicalUserOperationAuthorized(
          coreDb,
          actor,
          definition.policyOperation,
          memory === 'create'
        );
      if (!isCurrentUserAuthorized()) throw denied();
      scope = { kind: 'user' };
      break;
    }
    case 'server':
      if (entry.kind !== 'public') throw denied();
      if (!coreDb && entry.actor.kind !== 'local')
        throw new OperationError(
          'operation_storage_unavailable',
          'Operation authority storage is unavailable.',
          503
        );
      try {
        if (
          evaluateProductAuthorization(
            coreDb,
            entry.actor,
            {
              kind: 'server',
              family: definition.target.kind === 'server' ? definition.target.family : undefined,
            },
            definition.policyOperation,
            definition.mutating
          ).effect !== 'allow'
        )
          throw denied();
      } catch (error) {
        if (error instanceof HTTPException && error.status === 403) throw denied(error);
        if (error instanceof DeploymentAdminRequiredError)
          throw new OperationError(
            'deployment_admin_required',
            'Current deployment administrator authority is required.',
            403,
            { cause: error }
          );
        if (isSqliteError(error) || !coreDb?.sqlite.open)
          throw new OperationError(
            'operation_storage_unavailable',
            'Operation authority storage is unavailable.',
            503,
            { cause: error }
          );
        throw error;
      }
      scope = { kind: 'server' };
      break;
    case 'authorized-workspace-set':
      if (!coreDb) throw denied();
      if (entry.kind === 'coordinator') {
        const workspaceIds = resolveCoordinatorWorkspaceCandidates(dependencies, entry, definition);
        if (!workspaceIds) throw denied();
        scope = {
          kind: 'authorized-workspace-set',
          workspaceIds,
        };
      } else {
        if (entry.kind !== 'public') throw denied();
        scope = {
          kind: 'authorized-workspace-set',
          workspaceIds: authorizedWorkspaceSet(
            coreDb,
            entry.actor,
            definition,
            getControlStoreWorkerClient()
          ),
        };
      }
      break;
    case 'body-workspace':
    case 'opaque-child-workspace':
    case 'actor-quick-chat-workspace': {
      if (!coreDb || !store) throw denied();
      let workspaceId: string;
      switch (definition.scope.kind) {
        case 'body-workspace':
          workspaceId = selector(input, definition.scope.field);
          break;
        case 'actor-quick-chat-workspace':
          if (entry.kind !== 'public') throw denied();
          // Ordinary principal initialization stays with authentication; the administrator bearer initializes only its own Quick Chat.
          if (
            entry.actor.kind === 'token' &&
            isCurrentDeploymentAdministrator(coreDb, entry.actor)
          ) {
            try {
              await ensureUserQuickChatWorkspace({ coreDb, store, userId: entry.actor.userId });
            } catch (error) {
              if (error instanceof WorkspaceOwnerMembershipRemovedError) throw denied();
              throw error;
            }
          }
          workspaceId = quickChatWorkspaceIdForUser(entry.actor.userId, coreDb.dataRoot);
          break;
        case 'opaque-child-workspace':
          switch (definition.scope.childOwner) {
            case 'automation': {
              resolvedLineage =
                (await readAutomationOperationLineage(
                  dependencies.automationStore,
                  selector(input, definition.scope.childField)
                )) ?? undefined;
              if (!resolvedLineage) throw denied();
              workspaceId = resolvedLineage.workspaceId;
              break;
            }
            case 'pending-request':
              workspaceId = selector(input, definition.scope.field);
              break;
            case 'turn':
              resolvedLineage = readTurnOperationLineage(
                store,
                selector(input, definition.scope.childField),
                'access-denied'
              );
              workspaceId = resolvedLineage.workspaceId;
              break;
            case 'scheduler-attempt':
              try {
                workspaceId = requireSchedulerExecutionAttempt(
                  coreDb,
                  selector(input, definition.scope.childField)
                ).workspaceId;
              } catch {
                throw denied();
              }
              break;
            default:
              return unknownStrategy(definition.scope);
          }
          break;
      }
      if (entry.kind === 'worker' && workspaceId !== entry.lineage.workspaceId) throw denied();
      const readLifecycle = () => {
        const authority = resolveWorkspaceAuthoritySnapshot(coreDb.dataRoot);
        if (
          authority?.workspacesComplete &&
          (authority.mode === 'all' || authority.targetWorkspaceId === workspaceId)
        ) {
          const row = authority.workspaces[workspaceId];
          return row
            ? {
                state: row.lifecycleState,
                generation: row.generation,
                deleteAfter: row.deleteAfter,
                revision: row.revision,
                ownerId: row.ownerUserId,
              }
            : undefined;
        }
        return readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
      };
      const authorize = () => {
        const lifecycle = readLifecycle();
        const check = (policyOperation: OperationDefinition['policyOperation']) =>
          entry.kind === 'worker'
            ? currentWorkerLineageWorkspaceAuthority(
                coreDb,
                {
                  ...entry.lineage,
                  triggerActor: actorRef,
                },
                policyOperation,
                true
              )
            : authorizeWorkspace(coreDb, entry.actor, workspaceId, {
                ...definition,
                policyOperation,
                ...(entry.kind === 'public' &&
                  lifecycle?.generation != null && {
                    diagnoseOwnedScope: {
                      ownerUserId: lifecycle.ownerId,
                      assertAdmitted: () =>
                        assertScopeAdmitted(coreDb.dataRoot, 'workspace', workspaceId),
                    },
                  }),
              });
        const authorized = check(definition.policyOperation);
        if (authorized) {
          switch (definition.policyOperation) {
            case 'action.discover':
            case 'action.read':
              if (!check('workspace.read')) throw denied();
              break;
            case 'action.execute':
              if (!check('workspace.write')) throw denied();
              break;
          }
        }
        return { lifecycle, authorized };
      };
      // The bearer can publish its personal Workspace after the entry membership read.
      const { lifecycle, authorized } =
        definition.scope.kind === 'actor-quick-chat-workspace' &&
        entry.kind === 'public' &&
        entry.actor.kind === 'token'
          ? await withWorkerWorkspaceMembership(
              coreDb,
              {
                mode: 'workspace',
                workspaceId,
                memberUserIds: [entry.actor.userId],
                actor: {
                  kind: entry.actor.kind,
                  userId: entry.actor.userId,
                  ...(entry.actor.tokenId ? { tokenId: entry.actor.tokenId } : {}),
                  ...(entry.actor.tokenScope ? { tokenScope: entry.actor.tokenScope } : {}),
                  ...(entry.actor.tokenWorkspaceIds
                    ? { tokenWorkspaceIds: [...entry.actor.tokenWorkspaceIds] }
                    : {}),
                },
              },
              authorize
            )
          : authorize();
      if (
        definition.scope.kind === 'actor-quick-chat-workspace' &&
        (!authorized || typeof authorized === 'string' || !authorized.isOwner)
      )
        throw denied();
      if (definition.target.kind === 'workspace-deletion') {
        if (
          entry.kind !== 'public' ||
          (!authorized &&
            !(
              dependencies.dataRoot &&
              hasWorkspaceDeletionRetryAuthority(coreDb, entry.actor, workspaceId, {
                dataRoot: dependencies.dataRoot,
                requestId: selector(input, 'requestId'),
              })
            ))
        )
          throw denied();
      } else {
        if (!authorized) throw denied();
      }
      // Scope diagnosis follows credential eligibility, before unreadable Thread history can mask it.
      if (lifecycle?.state === 'deleted' && definition.target.kind !== 'workspace-deletion')
        throw denied();
      if (lifecycle?.state !== 'deleted')
        assertScopeAdmitted(coreDb.dataRoot, 'workspace', workspaceId);
      // Deletion close hides reads. A capture fence does not: the caller remains eligible.
      if (
        definition.target.kind !== 'workspace-deletion' &&
        !definition.mutating &&
        getControlStoreWorkerClient().isWorkspaceLifecycleClosed(coreDb.dataRoot, workspaceId)
      )
        throw denied();
      if (definition.scope.kind === 'opaque-child-workspace') {
        switch (definition.scope.childOwner) {
          case 'automation':
            break;
          case 'pending-request': {
            const target = dependencies.resolveWorkspaceTarget?.(workspaceId);
            if (!target) throw denied();
            resolvedLineage =
              (await readPendingOperationLineage(
                coreDb.dataRoot,
                target,
                selector(input, definition.scope.childField),
                {
                  actorId: entry.actor.userId,
                  actorAuthority: {
                    isDeploymentAdministrator: entry.administratorEligible === true,
                    policyPermits: true,
                    policyVersionId: 'admission',
                  },
                }
              )) ?? undefined;
            break;
          }
          case 'turn':
          case 'scheduler-attempt':
            break;
          default:
            return unknownStrategy(definition.scope);
        }
        if (
          definition.scope.kind !== 'opaque-child-workspace' ||
          definition.scope.childOwner !== 'scheduler-attempt'
        ) {
          if (!resolvedLineage || resolvedLineage.workspaceId !== workspaceId) throw denied();
        }
        if (resolvedLineage?.threadId)
          requireThreadAudience(
            store,
            coreDb,
            entry,
            workspaceId,
            resolvedLineage.threadId,
            definition.policyOperation
          );
      }
      resolveTarget(
        definition.target,
        input,
        dependencies,
        entry,
        workspaceId,
        definition.policyOperation
      );
      if (
        entry.kind === 'worker' &&
        definition.target.kind !== 'addressed-thread' &&
        definition.target.kind !== 'addressed-turn' &&
        !(
          definition.target.kind === 'optional-addressed-thread' &&
          input[definition.target.threadField] !== undefined
        ) &&
        !resolvedLineage?.threadId
      )
        requireThreadAudience(
          store,
          coreDb,
          entry,
          workspaceId,
          entry.lineage.threadId,
          definition.policyOperation
        );
      scope = { kind: 'workspace', workspaceId };
      if (
        definition.mutating &&
        definition.target.kind !== 'workspace-deletion' &&
        definition.target.kind !== 'workspace-schema' &&
        definition !== OPERATION_DEFINITIONS['workspace.archive'] &&
        definition !== OPERATION_DEFINITIONS['workspace.unarchive']
      )
        mutationWorkspaceId = workspaceId;
      break;
    }
    default:
      return unknownStrategy(definition.scope);
  }
  // Preserve the resource owner's refusal before applying additional credential ceilings.
  if (
    !permitsEntry({
      operationId: canonicalOperationIdForDefinition(definition),
      policyOperation: definition.policyOperation,
      input: {
        scope: input.scope,
        forMcpClient: input.forMcpClient,
        injectionPath: input.injectionPath,
        kind: input.kind,
      },
      actor: entry.kind === 'public' ? entry.actor : null,
      modelRole:
        entry.kind === 'coordinator'
          ? 'coordinator'
          : entry.kind === 'worker'
            ? 'worker'
            : entry.delivery === 'model'
              ? 'other'
              : null,
      principal: actorRef.kind + ':' + actorRef.id,
      delegated: token?.principalRef?.delegation === 'operations',
      ...(ceremony ? { ceremony } : {}),
    })
  )
    throw denied();
  if (definition === OPERATION_DEFINITIONS['conversation.submit']) await assertExposureAvailable();
  if (definition.mutationTarget)
    mutationWorkspaceId = resolveMutationTarget(
      definition.mutationTarget,
      input,
      dependencies,
      entry
    );
  const assertExecutionAvailable = () => {
    if (!agentExecutionEntries.has(definition)) return;
    try {
      assertAgentWorkNotPaused(
        dependencies.runtimeConfigManager?.current().openKitConfig.security?.pauseAgentWork
      );
    } catch (error) {
      if (error instanceof TurnStartValidationError)
        throw new OperationError(error.code, error.message, error.status, { cause: error });
      throw error;
    }
  };
  assertExecutionAvailable();
  let release: (() => void) | undefined;
  if (mutationWorkspaceId) {
    const mutationRoot = coreDb?.dataRoot;
    if (!mutationRoot) throw denied();
    const lifecycle = readWorkspaceLifecycle(coreDb.sqlite, mutationWorkspaceId);
    if (lifecycle && lifecycle.state !== 'active')
      throw frozenWorkspace(mutationWorkspaceId, false);
    if (
      isWorkspaceMutationGateClosed(
        getControlStoreWorkerClient(),
        mutationRoot,
        mutationWorkspaceId
      )
    )
      throw frozenWorkspace(
        mutationWorkspaceId,
        definition.mutating &&
          getControlStoreWorkerClient().isWorkspaceCaptureActive(mutationRoot, mutationWorkspaceId)
      );
    if (definition.mutating) {
      release =
        enterWorkspaceMutationGate(
          getControlStoreWorkerClient(),
          mutationRoot,
          mutationWorkspaceId
        ) ?? undefined;
      if (!release)
        throw frozenWorkspace(
          mutationWorkspaceId,
          definition.mutating &&
            getControlStoreWorkerClient().isWorkspaceCaptureActive(
              mutationRoot,
              mutationWorkspaceId
            )
        );
    }
  }
  const context: AdmittedOperationContext = {
    ...entry,
    actorRef,
    ...(entry.kind === 'public'
      ? { authentication: auditAuthenticationFromActor(entry.actor) }
      : {}),
    scope,
    ...(isCurrentUserAuthorized && { isCurrentUserAuthorized }),
    delivery: entry.kind === 'public' ? (entry.delivery ?? 'human') : 'model',
    ...(resolvedLineage ? { resolvedLineage } : {}),
    observeSuccessStatus: (status) => {
      if (!(definition.successStatuses ?? [definition.successStatus]).includes(status))
        throw new OperationError(
          'invalid_operation_output',
          'Operation returned an undeclared success status. Inspect the effect outcome; response validation does not undo committed effects.',
          500
        );
      entry.observeSuccessStatus?.(status);
    },
  };
  return {
    input,
    context,
    release,
    assertExposureAvailable: async () => {
      await assertExposureAvailable();
      assertExecutionAvailable();
    },
  };
}

/** Static wiring dispatches declared target strategies, including Recovery's distinct missing-lineage outcome. */
export function resolveTarget(
  target: OperationTarget,
  input: Record<string, unknown>,
  dependencies: OperationAdmissionDependencies,
  entry: Exclude<OperationInvocationContext, { kind: 'bootstrap' }>,
  workspaceId: string,
  operation: string
): void {
  switch (target.kind) {
    case 'addressed-thread':
      requireThreadAudience(
        dependencies.store!,
        dependencies.coreDb!,
        entry,
        workspaceId,
        selector(input, target.threadField),
        operation
      );
      return;
    case 'optional-addressed-thread':
      if (input[target.threadField] !== undefined)
        requireThreadAudience(
          dependencies.store!,
          dependencies.coreDb!,
          entry,
          workspaceId,
          selector(input, target.threadField),
          operation
        );
      return;
    case 'addressed-turn': {
      const threadId = selector(input, target.threadField);
      requireThreadAudience(
        dependencies.store!,
        dependencies.coreDb!,
        entry,
        workspaceId,
        threadId,
        operation
      );
      let lineage: ReturnType<typeof readTurnOperationLineage>;
      switch (target.lineage) {
        case 'turn':
          lineage = readTurnOperationLineage(
            dependencies.store!,
            selector(input, target.turnField),
            target.missing ?? 'not-found'
          );
          break;
        case 'recovery-checkpoint':
          lineage = readRecoveryOperationLineage(
            dependencies.store!,
            selector(input, target.turnField)
          );
          break;
        default:
          unknownStrategy(target);
      }
      if (workspaceId !== lineage.workspaceId) throw denied();
      if (lineage.threadId !== threadId)
        requireThreadAudience(
          dependencies.store!,
          dependencies.coreDb!,
          entry,
          workspaceId,
          lineage.threadId,
          operation
        );
      return;
    }
    case 'workspace':
    case 'authorized-workspaces':
    case 'automation':
    case 'workspace-deletion':
    case 'workspace-schema':
    case 'deleted-workspace':
    case 'deployment':
    case 'configured-runtime-target':
    case 'server':
    case 'user':
    case 'workspace-light-app':
    case 'invitation':
    case 'workspace-invitation':
    case 'workspace-member':
    case 'scheduler-admission':
      return;
    default:
      unknownStrategy(target);
  }
}

/** Mutation targets never replace primary scope or cache effect-time authority. */
function resolveMutationTarget(
  target: OperationMutationTarget,
  input: Record<string, unknown>,
  dependencies: OperationAdmissionDependencies,
  entry: OperationInvocationContext
): string {
  switch (target.kind) {
    case 'body-workspace':
      return selector(input, target.field);
    case 'invitation-workspace': {
      if (!dependencies.coreDb || entry.kind !== 'public') throw denied();
      const row = readInvitationOperationLineage(
        dependencies.coreDb,
        selector(input, target.field)
      );
      if (
        !row ||
        evaluateProductAuthorization(
          dependencies.coreDb,
          entry.actor,
          { kind: 'invitation', invitationId: selector(input, target.field) },
          'invitation.respond',
          true
        ).effect !== 'allow'
      )
        throw denied();
      return row.workspaceId;
    }
    default:
      return unknownStrategy(target.kind);
  }
}

/** Parses and admits a private read against its original command binding and current owners. */
export function admitInternalOperation(
  definition: InternalOperationDefinition,
  value: unknown,
  entry: AssistantOperationInvocationContext | OperationInvocationContext,
  binding: AssistantOperationInvocationContext,
  dependencies: OperationAdmissionDependencies
) {
  if (
    definition.binding !== 'internal' ||
    definition.mutating !== false ||
    definition.policyOperation !== 'workspace.read' ||
    definition.entryScope !== 'conversation.submit' ||
    !binding ||
    binding.kind !== 'assistant-command' ||
    !entry ||
    entry.kind !== 'assistant-command' ||
    entry.entryScope !== definition.entryScope ||
    binding.entryScope !== definition.entryScope ||
    !binding.actor?.userId ||
    !['local', 'session', 'token'].includes(binding.actor.kind) ||
    !isDeepStrictEqual(entry.actor, binding.actor) ||
    !binding.workspaceId ||
    entry.workspaceId !== binding.workspaceId ||
    !binding.threadId ||
    entry.threadId !== binding.threadId ||
    !binding.turnId ||
    entry.turnId !== binding.turnId ||
    normalizeCapabilityRequestId(binding.requestId) === null ||
    entry.requestId !== binding.requestId ||
    !(binding.signal instanceof AbortSignal) ||
    !(entry.signal instanceof AbortSignal)
  )
    throw denied();
  // The original command can always cancel a Tool, even when the loop has its own deadline.
  const signal = AbortSignal.any([binding.signal, entry.signal]);
  signal.throwIfAborted();
  if (value && typeof value === 'object') {
    for (const field of [
      'actor',
      'userId',
      'triggerActor',
      'workspaceId',
      'threadId',
      'turnId',
      'entryScope',
      'requestId',
      'signal',
      'launchId',
      'packageSnapshotId',
    ]) {
      if (Object.hasOwn(value, field))
        throw new OperationError(
          'bound_input_conflict',
          'Caller cannot supply trusted invocation identity.',
          403
        );
    }
  }
  const parsed = definition.inputSchema.safeParse(value);
  if (!parsed.success) throw new OperationError('invalid_request', 'Invalid operation input.', 400);
  const { coreDb, store } = dependencies;
  if (
    !coreDb ||
    !store ||
    coreDb.dataRoot !== store.getDataRoot() ||
    !authorizeWorkspace(coreDb, entry.actor, entry.workspaceId, definition)
  )
    throw denied();
  try {
    requireThreadAudience(
      store,
      coreDb,
      entry,
      entry.workspaceId,
      entry.threadId,
      definition.policyOperation
    );
    const thread = store.getThread(entry.workspaceId, entry.threadId);
    const turn = store.getTurn(entry.workspaceId, entry.threadId, entry.turnId);
    if (
      thread.entryPath !== 'conversation' ||
      (turn.status !== 'pending' && turn.status !== 'running') ||
      turn.triggerActor.kind !== 'user' ||
      turn.triggerActor.id !== entry.actor.userId
    )
      throw denied();
  } catch {
    throw denied();
  }
  return { input: parsed.data, context: { ...entry, signal } };
}
