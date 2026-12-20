import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { responsibleUserIdForActor, UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import type { z } from 'zod';
import { classifyUnusableCredentialDenial } from './auth/operation-authorizer.js';
import {
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from './auth/workspace-membership-worker-read.js';
import { withMainLoopOperation } from './main-loop-observer.js';
import type {
  AssistantOperationInvocationContext,
  InternalOperationDefinition,
  InternalOperationImplementations,
  OperationImplementations,
  OperationInvocationContext,
} from './operation-contract.js';
import { isSqliteError, OperationError } from './operation-error.js';
import {
  admitInternalOperation,
  admitOperation,
  type OperationAdmissionDependencies,
} from './operation-resolvers.js';

/** The native engine receives already composed behavior and only the existing admission owners. */
export type OperationInvoker<Ids extends JsonOperationId = JsonOperationId> = <K extends Ids>(
  id: K,
  value: unknown,
  entry: OperationInvocationContext
) => Promise<OperationOutput<K>>;

function resolveOperationMembershipSelector(
  id: string,
  definition: OperationDefinition,
  value: unknown,
  entry: OperationInvocationContext
): WorkspaceMembershipQuerySelector | null {
  const fields = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const boundWorkspaceId =
    entry.kind === 'coordinator'
      ? entry.workspaceId
      : entry.kind === 'worker'
        ? entry.bindings.workspaceId
        : undefined;
  const rawWorkspaceId = fields.workspaceId ?? boundWorkspaceId;
  const actorId =
    entry.kind === 'worker'
      ? responsibleUserIdForActor(entry.actor)
      : 'actor' in entry
        ? entry.actor.userId
        : undefined;
  const memberUserIds = [
    actorId,
    fields.memberUserId,
    fields.targetUserId,
    fields.ownerUserId,
  ].flatMap((candidate) => {
    const id = UserIdSchema.safeParse(candidate);
    return id.success ? [id.data] : [];
  });
  const invitationId =
    typeof fields.invitationId === 'string' &&
    fields.invitationId.length > 0 &&
    fields.invitationId.length <= 128
      ? fields.invitationId
      : undefined;
  const actorAuthority =
    entry.kind === 'public' || entry.kind === 'coordinator'
      ? {
          kind: entry.actor.kind,
          userId: entry.actor.userId,
          ...(entry.actor.sessionId ? { sessionId: entry.actor.sessionId } : {}),
          ...(entry.actor.tokenId ? { tokenId: entry.actor.tokenId } : {}),
          ...(entry.actor.tokenScope ? { tokenScope: entry.actor.tokenScope } : {}),
          ...(entry.actor.tokenWorkspaceIds
            ? { tokenWorkspaceIds: [...entry.actor.tokenWorkspaceIds] }
            : {}),
          ...(entry.actor.adminTokenId ? { adminTokenId: entry.actor.adminTokenId } : {}),
        }
      : undefined;
  const selection = {
    memberUserIds,
    ...(actorAuthority && { actor: actorAuthority }),
    ...(invitationId && { invitationId }),
    ...(id === 'workspace.my-invitation-list' && actorId && { inviteeUserId: actorId }),
    ...(id === 'workspace.member-list' && { listMembers: true }),
    ...(id === 'workspace.invitation-list' && { listInvitations: true }),
  };
  const parsedWorkspaceId =
    typeof rawWorkspaceId === 'string' ? WorkspaceIdSchema.safeParse(rawWorkspaceId) : null;
  const needsAll =
    definition.scope.kind === 'authorized-workspace-set' ||
    definition.target?.kind === 'invitation' ||
    definition.mutationTarget?.kind === 'invitation-workspace';
  if (needsAll) {
    return { mode: 'all', ...selection };
  }
  if (parsedWorkspaceId?.success) {
    return { mode: 'workspace', workspaceId: parsedWorkspaceId.data, ...selection };
  }
  if (
    definition.scope.kind === 'body-workspace' ||
    definition.scope.kind === 'opaque-child-workspace' ||
    definition.scope.kind === 'actor-quick-chat-workspace' ||
    id.startsWith('workspace.')
  ) {
    return { mode: 'all', ...selection };
  }
  return null;
}

/** The native engine receives already composed behavior and only the existing admission owners. */
export function createOperationEngine<const T extends Partial<OperationImplementations>>(
  implementations: T,
  dependencies: OperationAdmissionDependencies
): OperationInvoker<Extract<keyof T, JsonOperationId>> {
  return async <K extends Extract<keyof T, JsonOperationId>>(
    id: K,
    value: unknown,
    entry: OperationInvocationContext
  ): Promise<OperationOutput<K>> => {
    if (!Object.hasOwn(OPERATION_DEFINITIONS, id) || !Object.hasOwn(implementations, id))
      throw new OperationError('unsupported_operation', 'Unknown operation.', 400);
    const definition = OPERATION_DEFINITIONS[id];
    if (definition.binding !== 'json')
      throw new OperationError('unsupported_operation', 'Unknown operation.', 400);
    const recheckEntry = entry.recheckEntry;
    const membershipSelector = resolveOperationMembershipSelector(id, definition, value, entry);
    const runWithMembership = <R>(fn: () => Promise<R>): Promise<R> =>
      membershipSelector
        ? withWorkerWorkspaceMembership(dependencies.coreDb, membershipSelector, fn)
        : fn();
    return withMainLoopOperation(id, async () =>
      runWithMembership(async () => {
        try {
          if (recheckEntry) await recheckEntry();
          const admitted = await admitOperation(definition, value, entry, dependencies);
          try {
            if (recheckEntry) await recheckEntry();
            // A native credential ACK can wait after admission; never carry its earlier availability.
            await admitted.assertExposureAvailable?.();
            const implementation = implementations[id] as OperationImplementations[K];
            const context = {
              ...admitted.context,
              recheckAdmission: async () => {
                await runWithMembership(async () => {
                  if (recheckEntry) await recheckEntry();
                  const current = await admitOperation(
                    definition,
                    admitted.input,
                    entry,
                    dependencies
                  );
                  try {
                    if (recheckEntry) await recheckEntry();
                    await current.assertExposureAvailable?.();
                    if ('scope' in context && 'scope' in current.context)
                      context.scope = current.context.scope;
                  } finally {
                    current.release?.();
                  }
                });
              },
            };
            // Membership lists project the deciding rows themselves. Other reads can await
            // additional data, so check their Workspace again immediately before disclosure.
            const keyedRead =
              !definition.mutating && 'scope' in context && context.scope.kind === 'workspace';
            const membershipList =
              membershipSelector?.listMembers || membershipSelector?.listInvitations;
            if (keyedRead && membershipList) await context.recheckAdmission();
            return (await invokeDefinedOperation(definition, async () => {
              const result = implementation(
                admitted.input as OperationInput<K>,
                context as Parameters<OperationImplementations[K]>[1]
              );
              if (!keyedRead || !(result instanceof Promise)) return result;
              const output = await result;
              await context.recheckAdmission();
              return output;
            })) as OperationOutput<K>;
          } finally {
            admitted.release?.();
          }
        } catch (error) {
          if (entry.kind !== 'public') throw error;
          let classified = error;
          try {
            classified = classifyUnusableCredentialDenial(dependencies.coreDb, entry.actor, error);
          } catch (classificationError) {
            if (
              definition.scope.kind === 'server' &&
              (isSqliteError(classificationError) || !dependencies.coreDb?.sqlite.open)
            )
              throw new OperationError(
                'operation_storage_unavailable',
                'Operation authority storage is unavailable.',
                503,
                { cause: classificationError }
              );
            throw classificationError;
          }
          throw classified;
        }
      })
    );
  };
}

/** Creates one transient exact-key private binding; neither public dispatch nor registration can reach it. */
export function createInternalOperationEngine<
  const T extends Readonly<Record<string, InternalOperationDefinition>>,
>(
  definitions: T,
  implementations: InternalOperationImplementations<T>,
  dependencies: OperationAdmissionDependencies,
  binding: AssistantOperationInvocationContext
) {
  // Copy trusted identity and handler joins so later caller mutation cannot replace this run's binding.
  const retained = binding && { ...binding, actor: structuredClone(binding.actor) };
  const handlers = { ...implementations };
  return async <K extends keyof T & string>(
    id: K,
    value: unknown,
    entry: AssistantOperationInvocationContext | OperationInvocationContext
  ): Promise<z.output<T[K]['outputSchema']>> => {
    if (
      !Object.hasOwn(definitions, id) ||
      !Object.hasOwn(handlers, id) ||
      typeof handlers[id] !== 'function'
    )
      throw new OperationError('unsupported_operation', 'Unknown operation.', 400);
    const definition = definitions[id]!;
    const admitted = admitInternalOperation(definition, value, entry, retained, dependencies);
    return (await invokeDefinedOperation(
      definition,
      () => handlers[id](admitted.input as z.output<T[K]['inputSchema']>, admitted.context),
      admitted.context.signal
    )) as z.output<T[K]['outputSchema']>;
  };
}

/** Runs an admitted handler and validates its logical output through the same native mechanism. */
async function invokeDefinedOperation(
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

/** P20: the native public invoker; it admits each operation in the real entry context. */
export type EntryPort = OperationInvoker;
