import { randomUUID } from 'node:crypto';
import { goalOperations } from '../../goals/goal-commands.js';
import { goalTaskOperations } from '../../goals/goal-task-operations.js';
import { goalWakeOperations } from '../../goals/goal-wake-operations.js';
import { workspaceHistory } from '../../history/work-history.js';
import { endTurn } from '../../history/work-history-writes.js';
import { contentMount } from '../content-body.js';
import { getCoreStorageClient } from '../core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage-caller.js';
import { workspaceTarget } from '../workspace-target.js';
import type { StorageFixture } from './storage-fixture.js';

/** Admit a linked Worker through the Goal, wake and dispatch owners, not by inserting Task rows. */
export async function admitGoalWorker(
  { dataRoot, workspaceId }: StorageFixture,
  userId: string,
  agentId: string
) {
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'session' as const, userId };
  const owner = { kind: 'workspace' as const, workspaceId };
  const resource = {
    kind: 'container' as const,
    container: { kind: 'workspace' as const, id: workspaceId, owner },
  };
  const grant = (vault: boolean, notAfter?: string) => ({
    rootCardId: null,
    scope: {
      subjects: [{ kind: 'agent' as const, id: agentId }],
      actions: vault ? ['turn.run' as const, 'vault.use' as const] : ['turn.run' as const],
      resources: [resource],
    },
    ...(notAfter ? { notAfter } : {}),
  });
  const intent = 'Verify the guide';
  const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    caller,
    actor,
    operation: 'goal.create',
    requestId: randomUUID(),
    intent,
    delegation: grant(true),
  });
  const { goalId, threadId } = created.goal!;
  const address = { workspaceId, caller, threadId, goalId };
  const { value: selected } = await client.write(target, goalOperations.ops['goal.card.create'], {
    ...address,
    actor,
    operation: 'goal.card.create',
    requestId: randomUUID(),
    description: intent,
    disposition: 'selected',
  });
  const card = selected.cards[0]!;
  const contentRoot = contentMount(dataRoot, owner).root;
  const captureCoverage = { scope: 'server' as const, value: 'off' as const };
  const { value: coordinatorTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
    owner,
    caller: CORE_CALLER,
    goalId,
    contentRoot,
    captureCoverage,
  });
  if (!coordinatorTurnId) throw new Error('The selected card did not wake the Coordinator.');
  const text = JSON.stringify({
    schemaVersion: 1,
    objective: intent,
    acceptanceCriteria: ['Check the map'],
    contextRefs: [{ kind: 'thread', id: threadId }],
    resources: [{ kind: 'policy', resource, reason: 'Use the configured Worker setup.' }],
    expectedArtifacts: [],
    constraints: { maxContextTokens: 8000, maxWorkerIterations: 1 },
    verification: [{ kind: 'manual', description: 'Check the output.' }],
    reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Review the guide.' },
    escalationConditions: [],
    reviewContext: null,
  });
  const { value: task } = await client.write(target, goalTaskOperations.ops.dispatch, {
    ...address,
    coordinatorTurnId,
    taskThreadId: null,
    agentId,
    text,
    cardId: card.cardId,
    cardRevision: card.revision,
    intentRevision: created.goal!.intentRevision,
    requestId: randomUUID(),
    contentRoot,
    name: intent,
    hasRoom: true,
    role: 'worker',
    deliveryItemId: null,
    cadenceTickAt: null,
    facts: { text, agentId, agentProfileId: null, configVersion: null, captureCoverage },
  });
  await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), coordinatorTurnId, {
    outcome: 'completed',
  });
  const scope = () =>
    client.read(target, goalTaskOperations.ops.scope, {
      workspaceId,
      threadId: task.threadId,
      turnId: task.turnId,
      caller: CORE_CALLER,
    });
  const revise = async (vault?: boolean, notAfter?: string) => {
    const { goal } = await client.read(target, goalOperations.ops.read, address);
    return client.write(target, goalOperations.ops['goal.intent.revise'], {
      ...address,
      actor,
      operation: 'goal.intent.revise',
      requestId: randomUUID(),
      intent: 'Verify the revised guide',
      expectedRevision: goal!.intentRevision,
      ...(vault === undefined ? {} : { delegation: grant(vault, notAfter) }),
    });
  };
  const cut = () =>
    client.write(target, goalOperations.ops['goal.change.propose'], {
      ...address,
      actor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Stop the check',
      applyDirectly: true,
      operations: [
        {
          op: 'card.cut',
          cardId: card.cardId,
          expectedRevision: card.revision,
          reason: 'No longer needed',
        },
      ],
    });
  return { task, scope, revise, cut, cardId: card.cardId, goalId };
}
