// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  answerQuestion,
  askingTask,
  endOfTask,
  firstRun,
  openBeforeTheHost,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  openWorkersWithSecrets,
  SECRET_FILE,
} from '../test-support/worker-secret.js';

const READ_AND_WORK_ACTIONS = ['thread.read', 'workspace.write', 'network.egress', 'vault.use'];
const AGENT_ACTIONS = ['thread.read', 'workspace.write', 'network.egress', 'vault.use'];

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function createSharedThread(core: Core, workspaceId: string, name: string, caller: Caller) {
  return ok(
    await core.call('thread.create', { workspaceId, name, visibility: 'workspace' }, caller)
  ).id as string;
}

async function queueDirectTurn(
  core: Core,
  workspaceId: string,
  threadId: string,
  caller: Caller,
  input = 'Run the waiting work.'
): Promise<WorkerTask> {
  const started = ok(
    await core.call('turn.start', { workspaceId, threadId, input, agentId: WORKER_AGENT }, caller)
  );
  return { workspaceId, threadId, turnId: started.id as string };
}

function assertPlainPolicyRefusal(
  turn: Readonly<Record<string, unknown>>,
  forbiddenFragments: readonly string[]
) {
  expect(turn.status).toBe('failed');
  const error = turn.error as { code?: string; message?: string } | null;
  expect(error?.code).toBe('workspace_access_denied');
  expect(typeof error?.message).toBe('string');
  expect(error!.message!.length).toBeGreaterThan(0);
  for (const fragment of forbiddenFragments) {
    expect(error!.message).not.toContain(fragment);
  }
}

describe('a Turn starts under the current Policy', () => {
  it('ends waiting direct and scheduled Turns without launch when turn.run closes on their Threads, and lets the next Turn run', async () => {
    // A-POL-67, A-POL-104
    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    const { workspaceId, owner, member } = seed.team;
    const directThread = await createSharedThread(
      core,
      workspaceId,
      'Direct waiting',
      member.session
    );
    const plannedThread = await createSharedThread(
      core,
      workspaceId,
      'Scheduled waiting',
      member.session
    );

    const directTask = await queueDirectTurn(core, workspaceId, directThread, member.session);
    const schedule = await scheduleWork(
      core,
      workspaceId,
      member,
      new Date(Date.now() + 1_000).toISOString(),
      plannedThread
    );
    const plannedTask = await firstRun(core, workspaceId, owner, schedule);

    for (const target of [directThread, plannedThread]) {
      await restrictThread(core, workspaceId, owner, {
        target,
        readers: [owner, member],
        actions: READ_AND_WORK_ACTIONS,
        agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
      });
    }

    const immediate = await core.call(
      'turn.start',
      { workspaceId, threadId: directThread, input: 'Should not admit', agentId: WORKER_AGENT },
      member.session
    );
    expect(immediate.status).toBe(404);

    await host.connect();
    const endedDirect = await endOfTask(core, host, directTask, owner);
    const endedPlanned = await endOfTask(core, host, plannedTask, owner);

    // [C-G4]
    expect(host.turns).toHaveLength(0);
    expect(host.commands).toHaveLength(0);
    expect(host.given).toHaveLength(0);
    expect(host.failure).toBeUndefined();
    assertPlainPolicyRefusal(endedDirect, ['boundary-', 'reader-', 'agent-', directThread]);
    assertPlainPolicyRefusal(endedPlanned, ['boundary-', 'reader-', 'agent-', plannedThread]);

    const history = ok(
      await core.call('automation.history', { automationId: schedule.automationId }, owner.session)
    ).items[0]?.record;
    expect(history?.state).toBe('admission-accepted');
    expect(history?.turnId).toBe(plannedTask.turnId);

    for (const target of [directThread, plannedThread]) {
      await restrictThread(core, workspaceId, owner, {
        target,
        readers: [owner, member],
        actions: [...READ_AND_WORK_ACTIONS, 'turn.run'],
        agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
      });
    }

    const nextDirect = await queueDirectTurn(
      core,
      workspaceId,
      directThread,
      member.session,
      'Next direct work.'
    );
    const nextPlanned = await queueDirectTurn(
      core,
      workspaceId,
      plannedThread,
      member.session,
      'Next scheduled-thread work.'
    );
    expect((await endOfTask(core, host, nextDirect, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, nextPlanned, owner)).status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual(
      expect.arrayContaining([nextDirect.turnId, nextPlanned.turnId])
    );
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('starts waiting direct and scheduled Turns when turn.run stays open on their Threads', async () => {
    // A-POL-67, A-POL-104
    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    const { workspaceId, owner, member } = seed.team;
    const directThread = await createSharedThread(core, workspaceId, 'Direct open', member.session);
    const plannedThread = await createSharedThread(
      core,
      workspaceId,
      'Scheduled open',
      member.session
    );

    const directTask = await queueDirectTurn(core, workspaceId, directThread, member.session);
    const schedule = await scheduleWork(
      core,
      workspaceId,
      member,
      new Date(Date.now() + 1_000).toISOString(),
      plannedThread
    );
    const plannedTask = await firstRun(core, workspaceId, owner, schedule);

    for (const target of [directThread, plannedThread]) {
      await restrictThread(core, workspaceId, owner, {
        target,
        readers: [owner, member],
        actions: [...READ_AND_WORK_ACTIONS, 'turn.run'],
        agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
      });
    }

    await host.connect();
    expect((await endOfTask(core, host, directTask, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, plannedTask, owner)).status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual(
      expect.arrayContaining([directTask.turnId, plannedTask.turnId])
    );
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('rechecks turn.run after a Core restart between queueing and Host connection', async () => {
    // A-POL-67, A-POL-104
    seed.needHost();
    const { core: initialCore, host } = await openBeforeTheHost(seed);
    const { workspaceId, owner, member } = seed.team;
    const closedThread = await createSharedThread(
      initialCore,
      workspaceId,
      'Closed across restart',
      member.session
    );
    const openThread = await createSharedThread(
      initialCore,
      workspaceId,
      'Open across restart',
      member.session
    );

    const closedTask = await queueDirectTurn(
      initialCore,
      workspaceId,
      closedThread,
      member.session
    );
    const openTask = await queueDirectTurn(initialCore, workspaceId, openThread, member.session);

    await restrictThread(initialCore, workspaceId, owner, {
      target: closedThread,
      readers: [owner, member],
      actions: READ_AND_WORK_ACTIONS,
      agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
    });
    await restrictThread(initialCore, workspaceId, owner, {
      target: openThread,
      readers: [owner, member],
      actions: [...READ_AND_WORK_ACTIONS, 'turn.run'],
      agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
    });

    const { dataRoot } = initialCore;
    await initialCore.stop();
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();

    const endedClosed = await endOfTask(core, host, closedTask, owner);
    const endedOpen = await endOfTask(core, host, openTask, owner);

    assertPlainPolicyRefusal(endedClosed, ['boundary-', 'reader-', 'agent-', closedThread]);
    expect(endedOpen.status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([openTask.turnId]);
    expect(host.failure).toBeUndefined();

    await restrictThread(core, workspaceId, owner, {
      target: closedThread,
      readers: [owner, member],
      actions: [...READ_AND_WORK_ACTIONS, 'turn.run'],
      agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
    });
    const followUp = await queueDirectTurn(
      core,
      workspaceId,
      closedThread,
      member.session,
      'After restart re-open.'
    );
    expect((await endOfTask(core, host, followUp, owner)).status).toBe('completed');
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('honors a presented administrator credential while current and refuses it once revoked or restricted', async () => {
    // A-POL-74, A-POL-75, A-POL-80
    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    const { workspaceId, owner, administrator } = seed.team;
    const usable = await issueToken(core, administrator, administrator, {
      scope: 'server-admin',
    });
    const revocable = await issueToken(core, administrator, administrator, {
      scope: 'server-admin',
    });
    const usableHeader = { authorization: `Bearer ${usable.token}` };
    const revocableHeader = { authorization: `Bearer ${revocable.token}` };

    const allowedThread = await createSharedThread(
      core,
      workspaceId,
      'Admin allowed',
      owner.session
    );
    const revokedThread = await createSharedThread(
      core,
      workspaceId,
      'Admin revoked',
      owner.session
    );
    const restrictedThread = await createSharedThread(
      core,
      workspaceId,
      'Admin restricted',
      owner.session
    );

    const allowedTask = await queueDirectTurn(core, workspaceId, allowedThread, usableHeader);
    const revokedTask = await queueDirectTurn(core, workspaceId, revokedThread, revocableHeader);
    const restrictedTask = await queueDirectTurn(core, workspaceId, restrictedThread, usableHeader);

    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: revocable.tokenId },
        administrator.session
      )
    );
    await restrictThread(core, workspaceId, owner, {
      target: restrictedThread,
      readers: [owner],
      actions: READ_AND_WORK_ACTIONS,
      agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
    });

    await host.connect();
    const endedAllowed = await endOfTask(core, host, allowedTask, owner);
    const endedRevoked = await endOfTask(core, host, revokedTask, owner);
    const endedRestricted = await endOfTask(core, host, restrictedTask, owner);

    expect(endedAllowed.status).toBe('completed');
    assertPlainPolicyRefusal(endedRevoked, ['boundary-', 'reader-', 'agent-', revokedThread]);
    assertPlainPolicyRefusal(endedRestricted, ['boundary-', 'reader-', 'agent-', restrictedThread]);
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([allowedTask.turnId]);
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('delivers an answered question without starting a continuation Turn when turn.run is closed on the Thread', async () => {
    // A-POL-67, A-POL-104, A-PRT-70
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;
    const { task, requestId } = await askingTask(core, host, workspaceId, member);
    expect(host.turns).toHaveLength(1);

    await restrictThread(core, workspaceId, owner, {
      target: task.threadId,
      readers: [owner, member],
      actions: [...READ_AND_WORK_ACTIONS, 'approval.respond'],
      agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
    });

    const answered = await answerQuestion(core, member, task, requestId, 'Left');
    expect(answered.status, answered.raw).toBe(200);

    // Nobody may go on here, so Core writes the answer on a completed Turn that runs no agent.
    const readAnswers = async () => {
      const list = { workspaceId, threadId: task.threadId, limit: 100 };
      const { items } = ok(await core.call('thread.items', list, owner.session));
      return items.filter(({ type }: { type: string }) => type === 'user-input-response');
    };
    await expect.poll(async () => (await readAnswers()).length, { timeout: 15_000 }).toBe(1);
    const [answer] = await readAnswers();
    expect(answer).toMatchObject({ userInputRequestId: requestId, answers: { side: ['Left'] } });

    // Work that came after the answer runs to its end, and the closed Thread started nothing before it.
    const later = await startTask(core, workspaceId, member);
    expect((await endOfTask(core, host, later, member)).status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([task.turnId, later.turnId]);
    const { turns, pendingRequests } = ok(
      await core.call('thread.dashboard', { workspaceId, threadId: task.threadId }, owner.session)
    );
    expect(turns).toMatchObject([{ id: answer.turnId, status: 'completed' }]);
    expect(answer.turnId).not.toBe(task.turnId);
    expect(pendingRequests ?? []).toEqual([]);
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('releases the Sandbox, lease, and secret files on a refusal right before launch, and lets the next Turn start', async () => {
    // A-POL-67, A-POL-104
    const secretMaterial = 'runtime-secret-file-value-7c31';
    const { core, host } = await openWorkersWithSecrets(seed, [
      {
        id: 'github-token',
        material: secretMaterial,
        way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
      },
    ]);
    const { workspaceId, owner, member, administrator } = seed.team;
    const threadId = await createSharedThread(
      core,
      workspaceId,
      'Post-placement cleanup',
      member.session
    );

    let restrictedAtBaseline = false;
    let markRestricted!: () => void;
    const baselineRestricted = new Promise<void>((resolve) => {
      markRestricted = resolve;
    });
    host.beforeChecks = async (mode) => {
      if (mode !== 'baseline' || restrictedAtBaseline) return;
      restrictedAtBaseline = true;
      await restrictThread(core, workspaceId, owner, {
        target: threadId,
        readers: [owner, member],
        actions: READ_AND_WORK_ACTIONS,
        agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
      });
      markRestricted();
    };

    const refusedTask = await queueDirectTurn(core, workspaceId, threadId, member.session);
    await baselineRestricted;
    const endedRefused = await endOfTask(core, host, refusedTask, owner);

    expect(restrictedAtBaseline).toBe(true);
    expect(host.turns).toHaveLength(0);
    expect(host.commands.map(({ operation }) => operation)).toContain('session.open');
    expect(host.commands.map(({ operation }) => operation)).toContain('session.close');
    expect(host.commands.map(({ operation }) => operation)).not.toContain('turn.start');
    const uses = ok(await core.call('vault.use-list', { workspaceId }, owner.session))
      .vaultUseRecords as readonly { outcome?: string; deliveredAt?: string | null }[];
    expect(
      uses.filter((use) => use.outcome === 'succeeded' && use.deliveredAt !== null).length
    ).toBeGreaterThanOrEqual(1);
    assertPlainPolicyRefusal(endedRefused, ['boundary-', 'reader-', 'agent-', threadId]);

    await expect.poll(() => countOpenSandboxes(core, seed), { timeout: 30_000 }).toBe(0);
    const cleanup = ok(await core.call('administration.cleanup-read', {}, administrator.session))
      .items as readonly { source?: string }[];
    const heldPlaceOrLease = cleanup.filter(({ source }) =>
      ['sandbox-runtime', 'execution-attempt', 'backend-session', 'harness-handle'].includes(
        source ?? ''
      )
    );
    expect(heldPlaceOrLease).toHaveLength(0);
    expect(
      host.desiredObjects.filter(({ kind, want }) => kind === 'sandbox' && want === 'run')
    ).toHaveLength(0);
    expect(host.stopOrders).not.toEqual([]);
    expect(host.failure).toBeUndefined();

    await restrictThread(core, workspaceId, owner, {
      target: threadId,
      readers: [owner, member],
      actions: [...READ_AND_WORK_ACTIONS, 'turn.run'],
      agent: { agentId: WORKER_AGENT, actions: AGENT_ACTIONS },
    });
    const nextTask = await queueDirectTurn(
      core,
      workspaceId,
      threadId,
      member.session,
      'Run after cleanup.'
    );
    expect((await endOfTask(core, host, nextTask, owner)).status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([nextTask.turnId]);
    expect(host.turns[0]?.place.secretFiles.get(SECRET_FILE)).toBe(secretMaterial);
    expect(host.failure).toBeUndefined();
  }, 120_000);
});
