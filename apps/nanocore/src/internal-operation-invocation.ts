import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { authorizeWorkspace } from './auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { type OperationAdmissionOwner, workspaceAuthority } from './operation-admission.js';
import type {
  AssistantOperationInvocationContext,
  InternalOperationDefinition,
  InternalOperationImplementations,
} from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { runDefined } from './operation-invocation.js';
import { requireThreadAccess } from './runtime/thread-access.js';
import { getTurnMetadata, workspaceHistory } from './runtime/work-history.js';
import { CORE_CALLER } from './storage/storage-caller.js';

/** Identity that a model may never supply to a private operation. */
const TRUSTED_FIELDS = [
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
] as const;

function denied(): OperationError {
  const { code, message, status } = WORKSPACE_ACCESS_DENIED;
  return new OperationError(code, message, status);
}

/**
 * Binds private read operations to one conversation command.
 *
 * Neither HTTP nor a tool catalog can reach them. Each call is checked against the command that it was
 * bound to: the same person, Workspace, Thread, Turn and request, while that Turn is still running.
 */
export function createInternalOperationEngine<
  const T extends Readonly<Record<string, InternalOperationDefinition>>,
>(
  definitions: T,
  implementations: InternalOperationImplementations<T>,
  owner: OperationAdmissionOwner,
  binding: AssistantOperationInvocationContext
) {
  // A later change of the caller's objects must not replace this binding.
  const bound = { ...binding, actor: structuredClone(binding.actor) };
  const handlers = { ...implementations };
  return async <K extends keyof T & string>(
    id: K,
    value: unknown,
    entry: AssistantOperationInvocationContext
  ): Promise<z.output<T[K]['outputSchema']>> => {
    if (
      !Object.hasOwn(definitions, id) ||
      !Object.hasOwn(handlers, id) ||
      typeof handlers[id] !== 'function'
    )
      throw new OperationError('unsupported_operation', 'Unknown operation.', 400);
    const definition = definitions[id]!;
    requireSameCommand(definition, bound, entry);
    // The command can always stop a tool, even when the tool loop has its own deadline.
    const signal = AbortSignal.any([bound.signal, entry.signal]);
    signal.throwIfAborted();
    if (
      value !== null &&
      typeof value === 'object' &&
      TRUSTED_FIELDS.some((field) => Object.hasOwn(value, field))
    )
      throw new OperationError(
        'bound_input_conflict',
        'Caller cannot supply trusted invocation identity.',
        403
      );
    const parsed = definition.inputSchema.safeParse(value);
    if (!parsed.success)
      throw new OperationError('invalid_request', 'Invalid operation input.', 400);
    await requireRunningCommand(owner, definition, bound);
    return (await runDefined(
      definition,
      () => handlers[id](parsed.data as z.output<T[K]['inputSchema']>, { ...entry, signal }),
      signal
    )) as z.output<T[K]['outputSchema']>;
  };
}

function requireSameCommand(
  definition: InternalOperationDefinition,
  bound: AssistantOperationInvocationContext,
  entry: AssistantOperationInvocationContext
): void {
  const { signal: boundSignal, ...expected } = bound;
  const { signal: entrySignal, ...presented } = entry;
  if (
    definition.binding !== 'internal' ||
    definition.mutating !== false ||
    definition.policyOperation !== 'workspace.read' ||
    expected.kind !== 'assistant-command' ||
    expected.entryScope !== definition.entryScope ||
    !expected.actor.userId ||
    !expected.workspaceId ||
    !expected.threadId ||
    !expected.turnId ||
    !expected.requestId ||
    !(boundSignal instanceof AbortSignal) ||
    !(entrySignal instanceof AbortSignal) ||
    !isDeepStrictEqual(presented, expected)
  )
    throw denied();
}

/** Checks that the person may still read the Thread and that the command's Turn has not ended. */
async function requireRunningCommand(
  owner: OperationAdmissionOwner,
  definition: InternalOperationDefinition,
  bound: AssistantOperationInvocationContext
): Promise<void> {
  const { actor, workspaceId, threadId, turnId } = bound;
  const running = await withWorkerWorkspaceMembership(
    owner,
    workspaceAuthority(owner, actor, workspaceId),
    async () => {
      if (!authorizeWorkspace(owner, actor, workspaceId, definition)) return false;
      const { thread } = await requireThreadAccess(
        owner,
        bound,
        workspaceId,
        threadId,
        definition.policyOperation
      );
      const turn = await getTurnMetadata(
        workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER),
        turnId
      );
      return (
        thread.entryPath === 'conversation' &&
        turn.threadId === threadId &&
        (turn.status === 'pending' || turn.status === 'running') &&
        turn.triggerActor.kind === 'user' &&
        turn.triggerActor.id === actor.userId
      );
    }
  ).catch((error: unknown) => {
    if (error instanceof OperationError && error.status === 503) throw error;
    throw denied();
  });
  if (!running) throw denied();
}
