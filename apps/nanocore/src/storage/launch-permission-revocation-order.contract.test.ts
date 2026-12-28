// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as identity from '../auth/identity-storage.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { OperationError } from '../operation-error-core.js';
import { checkLaunchPermission, type WaitingLaunch } from '../runtime/launch-permission.js';
import { copyRoot, disposeCores, joinWorkspace, ok } from '../test-support/core-process.js';
import { dispatchFor, workerDelegation } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  eventually,
  openBeforeTheHost,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openWorkspaceDbBesideCore } from './test-support/databases-beside-core.js';

let provider: ModelProvider;
let seed: WorkerSeed;
let queuedDataRoot: string;
let queuedWorkspaceId: string;
let queuedTaskThreadId: string;
let queuedTurnId: string;
let queuedGoalId: string;
let queuedCardId: string;
let adminUserId: string;
let revocableAdminTokenId: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { workspaceId, owner, administrator } = seed.team;
  queuedWorkspaceId = workspaceId;
  adminUserId = administrator.userId;

  const { core: heldCore } = await openBeforeTheHost(seed);
  queuedDataRoot = heldCore.dataRoot;
  await joinWorkspace(heldCore, workspaceId, owner, administrator);
  const { token: revocableAdminToken, tokenId } = await issueToken(
    heldCore,
    administrator,
    administrator,
    { scope: 'server-admin' }
  );
  revocableAdminTokenId = tokenId;

  const goalScript = (view: {
    readonly record: Parameters<typeof dispatchFor>[0] & {
      readonly cards: readonly unknown[];
      readonly tasks: readonly unknown[];
    };
    readonly results: readonly unknown[];
  }) =>
    view.record.cards.length > 0 && view.record.tasks.length + view.results.length === 0
      ? dispatchFor(view.record, 'Write the administrator guide.')
      : { text: 'Given.' };

  const heldReqId = randomUUID();
  queuedGoalId = `g_${heldReqId}`;
  const previousAnswer = provider.answer;
  provider.answer = (request) => {
    const userMessage = request.body.messages.findLast(
      ({ role }: { role: string }) => role === 'user'
    );
    const content =
      typeof userMessage?.content === 'string'
        ? userMessage.content
        : userMessage?.content?.map(({ text = '' }: { text?: string }) => text).join('');
    try {
      const parsed = JSON.parse(content ?? '') as { goal?: { goalId?: string } };
      if (parsed.goal?.goalId === queuedGoalId) {
        const results = request.body.messages
          .filter(({ role }: { role: string }) => role === 'tool')
          .map(({ content: toolContent }: { content: string | { text?: string }[] }) => {
            const text =
              typeof toolContent === 'string'
                ? toolContent
                : toolContent.map(({ text: part = '' }) => part).join('');
            try {
              return JSON.parse(text);
            } catch {
              return text;
            }
          });
        return goalScript({ record: parsed as never, results });
      }
    } catch {
      // Not a Goal Coordinator prompt.
    }
    return previousAnswer(request);
  };

  try {
    const { goal: heldGoal } = ok(
      await heldCore.call(
        'goal.create',
        {
          workspaceId,
          intent: 'Deterministic launch permission split-read control',
          delegation: workerDelegation(workspaceId, queuedGoalId),
        },
        { authorization: `Bearer ${revocableAdminToken}` },
        heldReqId
      )
    );
    const heldAddress = { workspaceId, goalId: heldGoal.goalId, threadId: heldGoal.threadId };
    ok(
      await heldCore.call(
        'goal.card.create',
        { ...heldAddress, description: 'Write the guide', disposition: 'selected' },
        administrator.session
      )
    );
    const queuedView = await eventually('queued Task before Core stop', async () => {
      const view = ok(await heldCore.call('goal.read', heldAddress, administrator.session));
      const task = view.tasks[0] as
        | { readonly threadId: string; readonly turns: readonly { readonly turnId: string }[] }
        | undefined;
      const firstCard = view.cards[0] as { readonly cardId: string } | undefined;
      return task && firstCard ? { task, cardId: firstCard.cardId } : undefined;
    });
    queuedCardId = queuedView.cardId;
    queuedTaskThreadId = queuedView.task.threadId;
    queuedTurnId = queuedView.task.turns[0]!.turnId;
  } finally {
    provider.answer = previousAnswer;
    await heldCore.stop();
  }
}, 240_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients();
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

function waitingLaunch(): WaitingLaunch {
  return {
    turn: {
      workspaceId: queuedWorkspaceId,
      threadId: queuedTaskThreadId,
      turnId: queuedTurnId,
    },
    storedTurn: {
      triggerActor: {
        kind: 'agent',
        id: GOAL_COORDINATOR_AGENT_ID,
        responsibleUserId: adminUserId,
      },
      agentId: WORKER_AGENT,
    },
    start: {
      credential: { kind: 'token', id: revocableAdminTokenId },
      serverAdminTokenId: revocableAdminTokenId,
    },
    queueEntryId: '',
  };
}

async function revokeAdminToken(dataRoot: string): Promise<void> {
  const result = await identity.applyAccessTokenLifecycleOffMain(dataRoot, {
    kind: 'revoke',
    actor: {
      kind: 'session',
      userId: adminUserId,
      adminTokenId: revocableAdminTokenId,
    },
    tokenId: revocableAdminTokenId,
  });
  expect(result.kind).toBe('revoke');
}

describe('Launch permission authority ordering across Goal task scope reads (A-POL-74, 2bcd5a13)', () => {
  it('returns workspace_access_denied when the initiating server-admin Token is revoked deterministically between Read 1 (authority) and Read 2 (goal task scope)', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const client = getCoreStorageClient(dataRoot);
    const originalRead = client.read.bind(client);
    let revokedBetweenReads = false;

    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, options) => {
      if (op === goalTaskOperations.ops.scope && !revokedBetweenReads) {
        revokedBetweenReads = true;
        await revokeAdminToken(dataRoot);
      }
      return originalRead(target, op, payload, options);
    });

    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(revokedBetweenReads).toBe(true);
    expect(permission.kind).toBe('refused');
    if (permission.kind === 'refused') {
      expect(permission.refusal.code).toBe('workspace_access_denied');
    }
  });

  it('returns workspace_access_denied when the initiating server-admin Token is revoked before Read 1', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    await revokeAdminToken(dataRoot);

    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(permission.kind).toBe('refused');
    if (permission.kind === 'refused') {
      expect(permission.refusal.code).toBe('workspace_access_denied');
    }
  });

  it('preserves goal_task_not_allowed when caller authority remains valid but the Goal delegation has expired', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const { sqlite } = openWorkspaceDbBesideCore(dataRoot, queuedWorkspaceId);
    try {
      const changed = sqlite
        .prepare(`UPDATE work_policy_statements SET not_after_ms = ? WHERE anchor_id = ?`)
        .run(Date.parse('2020-01-01T00:00:00.000Z'), queuedGoalId).changes;
      expect(changed).toBeGreaterThan(0);
    } finally {
      sqlite.close();
    }

    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(permission.kind).toBe('refused');
    if (permission.kind === 'refused') {
      expect(permission.refusal.code).toBe('goal_task_not_allowed');
    }
  });

  it('returns unavailable rather than masking an unavailable authority recheck after lost delegation', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const client = getCoreStorageClient(dataRoot);
    const originalRead = client.read.bind(client);
    const originalMembershipRead = identity.readWorkspaceMembershipOffMain;
    let revokedBetweenReads = false;

    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, options) => {
      if (op === goalTaskOperations.ops.scope && !revokedBetweenReads) {
        revokedBetweenReads = true;
        await revokeAdminToken(dataRoot);
      }
      return originalRead(target, op, payload, options);
    });

    vi.spyOn(identity, 'readWorkspaceMembershipOffMain').mockImplementation(async (root, input) => {
      if (revokedBetweenReads && root === dataRoot) {
        throw new OperationError(
          'operation_unavailable',
          'Simulated authority storage outage during recheck.',
          503
        );
      }
      return originalMembershipRead(root, input);
    });

    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(revokedBetweenReads).toBe(true);
    expect(permission.kind).toBe('unavailable');
  });

  it('keeps non-delegation refusals like card_cancelled intact without reclassifying or masking them', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const { sqlite } = openWorkspaceDbBesideCore(dataRoot, queuedWorkspaceId);
    try {
      const row = sqlite
        .prepare(`SELECT payload_json FROM goal_cards WHERE goal_id = ? AND card_id = ?`)
        .get(queuedGoalId, queuedCardId) as { readonly payload_json: string } | undefined;
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.stopping = {
        reason: 'Card cancelled in control test.',
        at: '2026-12-28T00:00:00.000Z',
        actorId: adminUserId,
      };
      sqlite
        .prepare(`UPDATE goal_cards SET payload_json = ? WHERE goal_id = ? AND card_id = ?`)
        .run(JSON.stringify(parsed), queuedGoalId, queuedCardId);
    } finally {
      sqlite.close();
    }

    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const membershipSpy = vi.spyOn(identity, 'readWorkspaceMembershipOffMain');
    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(permission.kind).toBe('refused');
    if (permission.kind === 'refused') {
      expect(permission.refusal.code).toBe('card_cancelled');
    }
    // Initial evaluateTurnStartAuthority + workspaceUserCaller read membership; no lost-delegation recheck.
    expect(membershipSpy).toHaveBeenCalledTimes(2);
  });
});
