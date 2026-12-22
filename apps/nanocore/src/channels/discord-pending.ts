import type { CoreServices } from '../composition/core-module.js';
import { authorityOf } from '../composition/history.js';
import { admitRequest } from '../operation-admission.js';
import {
  createCommandIntentCheck,
  passesCommandIntentCheck,
} from '../pending-request-operations.js';
import { getGate, listGates, workspaceIdFromTarget } from '../runtime/gate.js';
import type { StorageDbTarget } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type DiscordPendingView, discordView } from './discord-interaction.js';

export interface PendingSource {
  workspaceId: string;
  threadId: string;
  requestId: string;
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
    async () => {
      const actorAuthority = await authorityOf(services)({ actor, workspaceId, policyOperation });
      if (!actorAuthority.policyPermits) return [];
      return listGates(
        services.dataRoot,
        target,
        workspaceId,
        { actorId: userId, actorAuthority },
        { state: 'pending' }
      );
    }
  );
}

/** Binding proves account control only. The ordinary user's present policy and Gate decide whether the exact source is visible. */
export async function pendingFor(services: CoreServices, userId: string, source: PendingSource) {
  const { workspaceId, threadId, requestId } = source;
  const actor = { kind: 'session' as const, userId };
  const access = {
    workspaceId,
    threadId,
    policyOperation: 'approval.respond' as const,
    mutating: true,
  };
  return admitRequest(services.admission, actor, access, async () => {
    const actorAuthority = await authorityOf(services)({
      actor,
      workspaceId,
      policyOperation: access.policyOperation,
    });
    if (!actorAuthority.policyPermits) return null;
    const target = await workspaceTarget(services.dataRoot, workspaceId, { access: 'read' });
    const record = await getGate(services.dataRoot, target, requestId, {
      actorId: userId,
      actorAuthority,
    });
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
        createCommandIntentCheck(services.commandIntentChecks)(record, actor)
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
