import { canonicalJsonText } from '@openkit/protocol';
import type { CoreServices } from '../composition/core-module.js';
import { authorityOf } from '../composition/history.js';
import { admitRequest } from '../operation-admission.js';
import {
  createCommandIntentCheck,
  passesCommandIntentCheck,
} from '../pending-request-operations.js';
import { getGate } from '../runtime/gate.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { DiscordPendingView } from './discord-interaction.js';

export interface PendingSource {
  workspaceId: string;
  threadId: string;
  requestId: string;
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
  if (gate.requesterKind === 'automation') return { status: 'app-only', automation: true };
  const effect = gate.governedIntent;
  const questions = gate.questions;
  if (gate.kind === 'approval') {
    if (effect?.operation !== 'workspace.resource-access-change' || !effect.change)
      return { status: 'app-only' };
  } else if (
    !questions?.length ||
    questions.some((q) => !q || typeof q !== 'object' || !('isSecret' in q) || q.isSecret !== false)
  )
    return { status: 'app-only' };
  return {
    status: 'available',
    kind: gate.kind,
    workspaceId: source.workspaceId,
    threadId: source.threadId,
    pendingRequestId: source.requestId,
    turnId: gate.raisingTurnId,
    content: canonicalJsonText(gate.kind === 'approval' ? effect?.change : questions),
    responseAllowed: true,
  };
}
