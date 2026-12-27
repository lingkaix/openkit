import type { CoreServices } from '../composition/core-module.js';
import { authorityOf } from '../composition/history.js';
import {
  type GateReadCaller,
  gateDecisionRecorded,
  getGate,
  listGates,
  workspaceIdFromTarget,
} from '../history/gate.js';
import {
  createCommandIntentCheck,
  passesCommandIntentCheck,
} from '../history/pending-request-operations.js';
import { admitRequest } from '../operation-admission.js';
import type { StorageDbTarget } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type DiscordPendingView, discordView } from './discord-interaction.js';
import type { DiscordResponseOrigin } from './discord-storage.js';

export interface PendingSource {
  workspaceId: string;
  threadId: string;
  requestId: string;
}

/** The same checked destination for an interaction or an attention link. */
export function requestPath({ workspaceId, threadId, requestId }: PendingSource) {
  return `/tasks/${encodeURIComponent(workspaceId)}/${encodeURIComponent(threadId)}?${new URLSearchParams({ requestId })}`;
}

/** Discovery is per person. Each reference is checked again with its exact Thread before publication. */
export async function pendingIn(
  services: CoreServices,
  userId: string,
  target: StorageDbTarget<'workspace'>
) {
  const workspaceId = workspaceIdFromTarget(target);
  const actor = { kind: 'session' as const, userId };
  const policyOperation = 'approval.respond' as const;
  return admitRequest(
    services.admission,
    actor,
    { workspaceId, policyOperation, mutating: true },
    async (reader) => {
      const actorAuthority = await authorityOf(services)({ actor, workspaceId, policyOperation });
      if (!actorAuthority.policyPermits) return [];
      return listGates(
        services.dataRoot,
        target,
        workspaceId,
        { actorId: userId, actorAuthority, reader },
        { state: 'pending' }
      );
    }
  );
}

/** Binding proves account control only. Current access applies to inspection and retained acknowledgements. */
async function withAccess<T>(
  services: CoreServices,
  userId: string,
  { workspaceId, threadId }: PendingSource,
  read: (target: StorageDbTarget<'workspace'>, caller: GateReadCaller) => Promise<T>
) {
  const actor = { kind: 'session' as const, userId };
  const access = {
    workspaceId,
    threadId,
    policyOperation: 'approval.respond' as const,
    mutating: true,
  };
  return admitRequest(services.admission, actor, access, async (reader) => {
    const actorAuthority = await authorityOf(services)({
      actor,
      workspaceId,
      policyOperation: access.policyOperation,
    });
    if (!actorAuthority.policyPermits) return null;
    const target = await workspaceTarget(services.dataRoot, workspaceId, { access: 'read' });
    return read(target, { actorId: userId, actorAuthority, reader });
  });
}

export async function responseRecorded(
  services: CoreServices,
  source: DiscordResponseOrigin,
  commandId: string
) {
  const { userId, operation, threadId, workspaceId, turnId, requestId } = source;
  return withAccess(services, userId, source, (target, caller) =>
    gateDecisionRecorded(services.dataRoot, target, {
      caller,
      operation,
      workspaceId,
      threadId,
      turnId,
      requestId,
      commandId,
    })
  );
}

export async function pendingFor(services: CoreServices, userId: string, source: PendingSource) {
  const { threadId, requestId } = source;
  return withAccess(services, userId, source, async (target, caller) => {
    const record = await getGate(services.dataRoot, target, requestId, caller);
    if (
      !record ||
      record.state !== 'pending' ||
      record.threadId !== threadId ||
      record.responsibleUserId !== userId ||
      (record.expiresAt && Date.parse(record.expiresAt) <= Date.now())
    )
      return null;
    if (
      !(await passesCommandIntentCheck(() =>
        createCommandIntentCheck(services.commandIntentChecks)(record, { kind: 'session', userId })
      ))
    )
      return null;
    return record;
  });
}

/** Never show a captured tool call, a secret question or an unsupported approval in a DM. */
export async function inspectPending(
  services: CoreServices,
  userId: string,
  source: PendingSource
): Promise<DiscordPendingView> {
  const gate = await pendingFor(services, userId, source);
  if (!gate) return { status: 'unavailable', code: 'not_found' };
  return discordView(gate);
}
