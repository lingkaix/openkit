// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  disposeCores,
  ok,
  type Person,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import {
  admitConversations,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  eventually,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { PATIENCE, released } from '../test-support/worker-files.js';

/*
 * Archive and unarchive lose nothing: after a Workspace comes back, a person goes on in earlier
 * Threads with the next Task and the next message without an intermediate step, while no work
 * starts merely because the Workspace returned. Lifecycle contract rule A4
 * (docs/core/lifecycle-contract.json), A-STO-44 (docs/core/storage.md).
 */

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});
afterEach(stopCores);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function turnIdsOf(
  core: Awaited<ReturnType<typeof openWorkers>>['core'],
  workspaceId: string,
  threadId: string,
  session: Person['session']
): Promise<string[]> {
  const { runs } = ok(
    await core.call('thread.timeline', { workspaceId, threadId, view: 'runs' }, session)
  );
  return (runs as Array<{ id: string }>).map((t) => t.id);
}

describe('a Thread goes on after its Workspace was archived and unarchived', () => {
  it('continues with the next Task and the next message for each permitted member, starts no work on unarchive, and holds across unarchive replay and double archive', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await admitConversations(core, provider, administrator);
    let workerStarts = 0;
    host.worker = async (turn) => {
      workerStarts += 1;
      await completeTurn(turn);
    };

    // 1. Run an initial Worker Task in a shared Thread and an initial Assistant message in another Thread.
    const first = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
    await released(core, seed);
    expect(workerStarts).toBe(1);

    const assistantThreadId = ok(
      await core.call('thread.create', { workspaceId, name: 'Notes' }, owner.session)
    ).id as string;
    const firstMsg = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId: assistantThreadId,
          input: 'Before archive.',
          targetRef: 'internal-role:assistant',
        },
        owner.session
      )
    );
    expect(firstMsg.turn.status).toBe('completed');

    // 2. Archive and unarchive with an explicit requestId.
    expect(
      ok(await core.call('workspace.archive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('archived');
    const unarchiveRequestId = randomUUID();
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, unarchiveRequestId))
        .state
    ).toBe('active');

    // Standard 2: nothing starts work merely because the Workspace came back.
    expect(workerStarts).toBe(1);
    expect(await turnIdsOf(core, workspaceId, first.threadId, owner.session)).toEqual([
      first.turnId,
    ]);

    // Standard 3: repeating workspace.unarchive with the same requestId is idempotent and starts no work.
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, unarchiveRequestId))
        .state
    ).toBe('active');
    expect(workerStarts).toBe(1);

    // Standard 1: the owner starts the next Task in the earlier Worker Thread without an intermediate step.
    const secondTask: WorkerTask = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(
        await core.call(
          'task.start',
          { workspaceId, threadId: first.threadId, input: 'Continue after unarchive.' },
          owner.session
        )
      ).turn.id as string,
    };
    const secondEnd = await endOfTask(core, host, secondTask, owner);
    expect(secondEnd.status).toBe('completed');
    await released(core, seed);
    expect(workerStarts).toBe(2);

    // Standard 1: another permitted Workspace member sends the next message to the Worker in that shared Thread.
    const targets = ok(
      await core.call(
        'conversation.targets',
        { workspaceId, threadId: first.threadId },
        member.session
      )
    ).targets as Array<{ targetRef: string; availability: string }>;
    const threadWorker = targets.find((t) => t.targetRef.startsWith('running-worker:'));
    expect(threadWorker?.availability).toBe('available');
    const memberMsgTurnId = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId: first.threadId,
          input: 'Member follow-up after unarchive.',
          targetRef: threadWorker!.targetRef,
        },
        member.session
      )
    ).turn.id as string;
    const memberEnd = await endOfTask(
      core,
      host,
      { workspaceId, threadId: first.threadId, turnId: memberMsgTurnId },
      member
    );
    expect(memberEnd.status).toBe('completed');
    await released(core, seed);
    expect(workerStarts).toBe(3);

    // Standard 1: next Assistant message in the earlier Assistant Thread also works.
    const secondMsg = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId: assistantThreadId,
          input: 'After unarchive.',
          targetRef: 'internal-role:assistant',
        },
        owner.session
      )
    );
    expect(secondMsg.turn.status).toBe('completed');

    // Standard 3: archiving and unarchiving a second time keeps both Task and message working.
    expect(
      ok(await core.call('workspace.archive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('archived');
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    expect(workerStarts).toBe(3);

    const thirdTask: WorkerTask = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(
        await core.call(
          'task.start',
          { workspaceId, threadId: first.threadId, input: 'Continue after second unarchive.' },
          owner.session
        )
      ).turn.id as string,
    };
    expect((await endOfTask(core, host, thirdTask, owner)).status).toBe('completed');
    await released(core, seed);
    expect(workerStarts).toBe(4);
  }, 180_000);

  it('keeps archive with running work and delete-after-archive working, and lets earlier Threads continue after unarchive', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await admitConversations(core, provider, administrator);
    host.worker = async (turn) => {
      await completeTurn(turn);
    };

    const workerTask = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, workerTask, owner)).status).toBe('completed');
    await released(core, seed);

    // Start a running Assistant Turn and hold the provider response open while workspace.archive runs.
    const assistantThreadId = ok(
      await core.call('thread.create', { workspaceId, name: 'Running work' }, owner.session)
    ).id as string;
    const prevAnswer = provider.answer;
    provider.answer = () => ({ text: 'partial', hold: true });
    const pendingSubmit = core
      .call(
        'conversation.submit',
        {
          workspaceId,
          threadId: assistantThreadId,
          input: 'Work in progress during archive.',
          targetRef: 'internal-role:assistant',
        },
        owner.session
      )
      .catch(() => undefined);
    try {
      await expect.poll(() => provider.waiting(), PATIENCE).toBeTruthy();

      // First archive attempt without confirmation reports cascade_confirmation_required for running work.
      const unconfirmed = await core.call(
        'workspace.archive',
        { workspaceId },
        owner.session,
        randomUUID()
      );
      expect(unconfirmed.status).toBe(409);
      expect(unconfirmed.body.code).toBe('cascade_confirmation_required');
      const confirmCascadeDigest = unconfirmed.body.details.confirmationDigest as string;

      // Confirmed archive drains running work and reaches archived.
      const archived = ok(
        await core.call(
          'workspace.archive',
          { workspaceId, confirmCascadeDigest },
          owner.session,
          randomUUID()
        )
      );
      expect(archived.state).toBe('archived');
      await pendingSubmit;
    } finally {
      provider.answer = prevAnswer;
    }

    // Unarchive and confirm both the earlier Worker Thread and the drained Assistant Thread continue cleanly.
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    const continued: WorkerTask = {
      workspaceId,
      threadId: workerTask.threadId,
      turnId: ok(
        await core.call(
          'task.start',
          { workspaceId, threadId: workerTask.threadId, input: 'Continue after running archive.' },
          owner.session
        )
      ).turn.id as string,
    };
    expect((await endOfTask(core, host, continued, owner)).status).toBe('completed');
    await released(core, seed);

    const nextAssistant = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId: assistantThreadId,
          input: 'Resume Assistant after running archive.',
          targetRef: 'internal-role:assistant',
        },
        owner.session
      )
    );
    expect(nextAssistant.turn.status).toBe('completed');

    // Standard 4: delete after archive on a Workspace behaves as before.
    const disposable = ok(
      await core.call('workspace.create', { name: 'Disposable' }, owner.session, randomUUID())
    ).id as string;
    const deleted = ok(
      await core.call(
        'workspace.archive',
        { workspaceId: disposable, deleteAfter: true },
        owner.session,
        randomUUID()
      )
    );
    expect(deleted.state).toBe('deleted');
    expect(deleted.remainingBackupIds.length).toBeGreaterThanOrEqual(1);
    expect(
      (await core.call('workspace.read', { workspaceId: disposable }, owner.session)).status
    ).toBe(403);
  }, 180_000);

  it('collapses missed Automation slots into an expired range after archive and unarchive instead of catching them up', async () => {
    const { workspaceId, owner } = seed.team;
    const { core: first, host } = await openWorkers(seed);
    let core = first;
    let workerStarts = 0;
    host.worker = async (turn) => {
      workerStarts += 1;
      await completeTurn(turn);
    };

    const intervalSeconds = 660;
    const initialLeadMs = 60_000;
    const scheduledAt = new Date(Date.now() + initialLeadMs).toISOString();
    const { automationId, threadId } = await scheduleWork(core, workspaceId, owner, scheduledAt);
    const paused = ok(
      await core.call(
        'automation.update',
        { automationId, expectedRevision: 2, status: 'paused', intervalSeconds },
        owner.session
      )
    );
    const active = ok(
      await core.call(
        'automation.update',
        {
          automationId,
          expectedRevision: paused.revision,
          status: 'active',
          scheduledAt,
        },
        owner.session
      )
    );

    // Archive the Workspace before the first slot fires so all elapsed slots occur while archived.
    expect(
      ok(await core.call('workspace.archive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('archived');
    await host.disconnect();
    await core.stop();

    // Advance past two expired slots (> 600s admission deadline) and just past the third live slot.
    const elapsedMs = initialLeadMs + intervalSeconds * 2 * 1000 + 15_000;
    core = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
      daysLater: elapsedMs / 86_400_000,
    });
    await host.connect();
    expect(workerStarts).toBe(0);

    // Reopen the Workspace; the scheduler applies the same expired-range rule as after server downtime.
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    const history = async () =>
      ok(await core.call('automation.history', { automationId }, owner.session)).items as Array<{
        readonly kind: string;
        readonly record: {
          readonly definitionRevision?: number;
          readonly state?: string;
          readonly turnId?: string;
          readonly reason?: string;
          readonly count?: number;
        };
      }>;
    const dueTurnId = await eventually(
      'the single live due scheduled Turn after unarchive',
      async () => {
        const items = await history();
        const live = items.find(
          (item) =>
            item.kind === 'occurrence' &&
            item.record.definitionRevision === active.revision &&
            item.record.state === 'admission-accepted'
        );
        return live?.record.turnId;
      }
    );
    expect(
      (await endOfTask(core, host, { workspaceId, threadId, turnId: dueTurnId }, owner)).status
    ).toBe('completed');
    await released(core, seed);

    const items = await history();
    const expired = items.filter((item) => item.kind === 'expired-range');
    const occurrences = items.filter((item) => item.kind === 'occurrence');
    expect(expired).toMatchObject([
      { kind: 'expired-range', record: { reason: 'deadline_elapsed', count: 2 } },
    ]);
    expect(occurrences).toHaveLength(1);
    expect(workerStarts).toBe(1);
  }, 180_000);
});
