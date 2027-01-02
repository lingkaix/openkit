// openkit-test-platform: posix
import { TurnOutcomeStreamEventSchema } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { PATIENCE, released } from '../test-support/worker-files.js';

async function openOutcomeStream(
  url: string,
  cookie: string,
  signal: AbortSignal
): Promise<{
  status: number;
  nextEvent: () => Promise<ReturnType<typeof TurnOutcomeStreamEventSchema.parse> | null>;
}> {
  const response = await fetch(url, {
    headers: { cookie, accept: 'text/event-stream' },
    signal,
  });
  if (!response.ok || !response.body) {
    return { status: response.status, nextEvent: async () => null };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queued: ReturnType<typeof TurnOutcomeStreamEventSchema.parse>[] = [];

  const pump = async () => {
    while (queued.length === 0) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const dataLines = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length === 0) continue;
        queued.push(TurnOutcomeStreamEventSchema.parse(JSON.parse(dataLines.join('\n'))));
      }
    }
    return queued.shift() ?? null;
  };

  return {
    status: response.status,
    nextEvent: async () => queued.shift() ?? (await pump()),
  };
}

describe('#644 Workspace Turn-outcome SSE stream contract', () => {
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

  it('streams completed and failed Turn outcomes only to the waiting viewer, replays by cursor, and rejects outsiders / revoked members', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, member, outsider } = seed.team;
    const baseUrl = `${core.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/turn-outcomes`;

    // 1. Outsider is refused 403 immediately.
    const outsiderController = new AbortController();
    const outsiderRes = await openOutcomeStream(
      baseUrl,
      outsider.session.cookie!,
      outsiderController.signal
    );
    expect(outsiderRes.status).toBe(403);
    outsiderController.abort();

    // 2. Owner and uninvolved member both open live streams (primed without replaying history).
    const ownerController = new AbortController();
    const memberController = new AbortController();
    const ownerStream = await openOutcomeStream(
      baseUrl,
      owner.session.cookie!,
      ownerController.signal
    );
    const memberStream = await openOutcomeStream(
      baseUrl,
      member.session.cookie!,
      memberController.signal
    );
    expect(ownerStream.status).toBe(200);
    expect(memberStream.status).toBe(200);

    const ownerPrimed = await ownerStream.nextEvent();
    const memberPrimed = await memberStream.nextEvent();
    expect(ownerPrimed).toMatchObject({ type: 'primed' });
    expect(memberPrimed).toMatchObject({ type: 'primed' });
    const primeCursor = ownerPrimed!.cursor;

    // 3. Owner starts a Turn that completes -> owner receives `completed`, uninvolved member receives nothing.
    host.worker = completeTurn;
    const completedTask = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, completedTask, owner)).status).toBe('completed');
    await released(core, seed);

    const completedEvent = await ownerStream.nextEvent();
    expect(completedEvent).toMatchObject({
      type: 'turn-outcome',
      workspaceId,
      threadId: completedTask.threadId,
      turnId: completedTask.turnId,
      outcome: 'completed',
      status: 'completed',
      viewerWaitsOn: true,
    });

    // 4. Owner starts a Turn that fails (credential hit) -> owner receives `failed`.
    host.collected = (mode) =>
      mode === 'capture' ? { outcome: 'credential_hit', file: 'secret.env' } : undefined;
    const failedTask = await startTask(core, workspaceId, owner, completedTask.threadId);
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'turn.read',
              { workspaceId, threadId: failedTask.threadId, turnId: failedTask.turnId },
              owner.session
            )
          ).status,
        PATIENCE
      )
      .toBe('failed');
    await released(core, seed);

    const failedEvent = await ownerStream.nextEvent();
    expect(failedEvent).toMatchObject({
      type: 'turn-outcome',
      workspaceId,
      threadId: failedTask.threadId,
      turnId: failedTask.turnId,
      outcome: 'failed',
      status: 'failed',
      viewerWaitsOn: true,
    });

    // 5. Cursor replay (`?since=primeCursor`) returns BOTH outcomes for owner and ZERO for uninvolved member.
    const ownerReplayCtrl = new AbortController();
    const ownerReplay = await openOutcomeStream(
      `${baseUrl}?since=${primeCursor}`,
      owner.session.cookie!,
      ownerReplayCtrl.signal
    );
    const replay1 = await ownerReplay.nextEvent();
    const replay2 = await ownerReplay.nextEvent();
    expect(replay1).toMatchObject({
      type: 'turn-outcome',
      turnId: completedTask.turnId,
      outcome: 'completed',
    });
    expect(replay2).toMatchObject({
      type: 'turn-outcome',
      turnId: failedTask.turnId,
      outcome: 'failed',
    });
    ownerReplayCtrl.abort();

    // Uninvolved member must have received zero events on both the live stream and a cursor replay.
    const memberReplayCtrl = new AbortController();
    const memberReplay = await openOutcomeStream(
      `${baseUrl}?since=${primeCursor}`,
      member.session.cookie!,
      memberReplayCtrl.signal
    );
    expect(memberReplay.status).toBe(200);
    const memberReplayEvent = await Promise.race([
      memberReplay.nextEvent(),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 300)),
    ]);
    expect(memberReplayEvent).toBe('timed-out');
    memberReplayCtrl.abort();

    const memberOutcome = await Promise.race([
      memberStream.nextEvent(),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 300)),
    ]);
    expect(memberOutcome).toBe('timed-out');

    // 6. Revoking member's access rejects subsequent connects with 403.
    const members = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const memberRow = members.items.find(
      (entry: { userId: string; revision: number }) => entry.userId === member.userId
    );
    ok(
      await core.call(
        'workspace.leave',
        { workspaceId, expectedRevision: memberRow.revision },
        member.session
      )
    );
    const revokedCtrl = new AbortController();
    const revokedRes = await openOutcomeStream(baseUrl, member.session.cookie!, revokedCtrl.signal);
    expect(revokedRes.status).toBe(403);
    revokedCtrl.abort();

    ownerController.abort();
    memberController.abort();
  }, 120_000);
});
