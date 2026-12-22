// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimWorkerTurnOffMain,
  listOpenExecutionSandboxesOffMain,
} from '../storage/execution-turn-storage-ops.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  completeTurn,
  endOfTask,
  eventually,
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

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

async function startWorkerTask(
  core: Core,
  workspaceId: string,
  person: Person,
  input = 'Do the work.',
  threadId?: string
): Promise<WorkerTask> {
  const thread =
    threadId ??
    ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Worker run', visibility: 'workspace' },
        person.session
      )
    ).id;
  const { turn } = ok(
    await core.call(
      'task.start',
      { workspaceId, threadId: thread, input, agentId: WORKER_AGENT },
      person.session
    )
  );
  return { workspaceId, threadId: thread, turnId: turn.id };
}

async function readTask(core: Core, task: WorkerTask, person: Person) {
  return ok(
    await core.call(
      'turn.read',
      { workspaceId: task.workspaceId, threadId: task.threadId, turnId: task.turnId },
      person.session
    )
  );
}

describe('WorkerTurnRunner end-to-end execution', () => {
  it('runs a Worker Turn with live inference, transcript verification, and exact Sandbox stop', async () => {
    const { workspaceId, owner, outsider } = seed.team;
    const { core, host } = await openWorkers(seed);
    let inferenceStatus = 0;
    let inferenceBody = '';
    host.worker = async (turn) => {
      await turn.start();
      const reply = await turn.infer('Say hello.');
      inferenceStatus = reply.status;
      inferenceBody = reply.text;
      turn.say('Finished with inference.');
      accepted(await turn.finish());
    };

    const task = await startWorkerTask(core, workspaceId, owner, 'Run inference and reply.');
    const finished = await endOfTask(core, host, task, owner);

    expect(inferenceStatus, inferenceBody).toBe(200);
    expect(finished.status).toBe('completed');
    expect(
      finished.items.some(
        (item: { type?: string; text?: string }) =>
          item.type === 'assistant-message' && item.text === 'Finished with inference.'
      )
    ).toBe(true);

    // Redacted AEP snapshot is persisted and readable via environment.snapshot-list / snapshot-read.
    const listed = ok(await core.call('environment.snapshot-list', { workspaceId }, owner.session));
    const snap = listed.items.find((item: { turnId?: string }) => item.turnId === task.turnId);
    expect(snap).toMatchObject({ workspaceId, threadId: task.threadId, turnId: task.turnId });
    const readSnap = ok(
      await core.call(
        'environment.snapshot-read',
        { workspaceId, snapshotId: snap.snapshotId },
        owner.session
      )
    );
    expect(readSnap).toEqual(snap);
    expect(
      (await core.call('environment.snapshot-list', { workspaceId }, outsider.session)).status
    ).toBe(403);
    expect(host.turns).toHaveLength(1);
    expect(host.turns[0]?.input).toBe('Run inference and reply.');

    // Late interrupt on an already-completed Turn is refused 409.
    const lateInterrupt = await core.call(
      'turn.interrupt',
      { workspaceId, threadId: task.threadId, turnId: task.turnId },
      owner.session
    );
    expect(lateInterrupt.status).toBe(409);

    // Claiming the same Turn with the exact same requestId/inputHash is idempotent (already-owned).
    const openSandboxes = await listOpenExecutionSandboxesOffMain(core.dataRoot);
    expect(openSandboxes).toHaveLength(0);

    await host.disconnect();
    await core.stop();
  });

  it('fails visibly on an incompatible Worker contract and releases the slot for the next Turn', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const ordinary = host.report;
    host.report = { contract: 'openkit-worker-v1', adapters: [] };

    const bad = await startWorkerTask(core, workspaceId, owner);
    const badEnded = await endOfTask(core, host, bad, owner);
    expect(badEnded).toMatchObject({
      status: 'failed',
      error: { code: 'worker_release_incompatible', message: expect.any(String) },
    });
    expect(host.turns).toHaveLength(0);

    host.report = ordinary;
    const good = await startWorkerTask(core, workspaceId, owner);
    const goodEnded = await endOfTask(core, host, good, owner);
    expect(goodEnded.status).toBe('completed');
    expect(host.turns).toHaveLength(1);

    await host.disconnect();
    await core.stop();
  });

  it('never invents completion on corrupt transcript or failed collection, preserving arrived answer', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    // 1. Corrupt transcript fails Turn.
    host.exported = () => Buffer.from('{broken json\n');
    const corrupt = await startWorkerTask(core, workspaceId, owner);
    const corruptEnded = await endOfTask(core, host, corrupt, owner);
    expect(corruptEnded.status).toBe('failed');

    // 2. Failed workspace.collect fails Turn while keeping the arrived assistant answer.
    host.exported = (path, turn) => turn.transcript(path);
    host.collected = (mode) =>
      mode === 'capture' ? { error: 'disk_full', status: 'failed' } : undefined;
    host.worker = async (turn) => {
      await turn.start();
      turn.say('Partial answer arrived.');
      accepted(await turn.finish());
    };
    const partial = await startWorkerTask(core, workspaceId, owner);
    const partialEnded = await endOfTask(core, host, partial, owner);
    expect(partialEnded.status).toBe('failed');
    expect(
      partialEnded.items.some(
        (item: { type?: string; text?: string }) =>
          item.type === 'assistant-message' && item.text === 'Partial answer arrived.'
      )
    ).toBe(true);

    await host.disconnect();
    await core.stop();
  });

  it('stays open across Host disconnect/reconnect and waits for Worker confirmation on interrupt', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    let markStarted!: () => void;
    const workerStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let finishFirst!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      turn.say('Survived reconnect.');
      markStarted();
      await firstReady;
      accepted(await turn.finish());
    };

    const task = await startWorkerTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    // Drop Host connection mid-Turn; Turn must stay running/open.
    await host.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const mid = await readTask(core, task, owner);
    expect(mid.completedAt).toBeNull();

    // Reconnect Host and finish Worker cleanly.
    await host.connect();
    finishFirst();
    const ended = await endOfTask(core, host, task, owner);
    expect(ended.status).toBe('completed');

    // Now test interrupt waiting for Worker confirmation.
    let releaseInterrupt!: () => void;
    const allowInterruptConfirm = new Promise<void>((resolve) => {
      releaseInterrupt = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await allowInterruptConfirm;
      accepted(await turn.finish(CANCELLED));
    };
    const interrupted = await startWorkerTask(core, workspaceId, owner);
    await workerTurn(host, interrupted);

    ok(
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: interrupted.threadId, turnId: interrupted.turnId },
        owner.session
      )
    );
    await eventually(
      'turn.interrupt command on Harness',
      async () => host.commands.find((c) => c.operation === 'turn.interrupt'),
      host
    );
    const stillCancelling = await readTask(core, interrupted, owner);
    expect(stillCancelling.completedAt).toBeNull();

    releaseInterrupt();
    const cancelledEnded = await endOfTask(core, host, interrupted, owner);
    expect(cancelledEnded.status).toBe('interrupted');

    await host.disconnect();
    await core.stop();
  });

  it('waits for exact_stop proof before using the Host slot and recovers crashed Turns without relaunching', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    // Block sandbox.delete proof so slot remains occupied after Turn 1 finishes Worker work.
    host.stops = false;
    host.worker = completeTurn;
    const first = await startWorkerTask(core, workspaceId, owner);
    await workerTurn(host, first);
    const second = await startWorkerTask(core, workspaceId, owner);

    // Wait briefly — second Turn must NOT launch while first Sandbox lacks exact_stop proof.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(host.turns).toHaveLength(1);

    // Allow stop proof -> Turn 1 finishes and Turn 2 launches and completes.
    host.stops = true;
    expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, second, owner)).status).toBe('completed');
    expect(host.turns).toHaveLength(2);

    // Test crash recovery: start a Turn that stays running, kill Core, restart Core.
    host.worker = async (turn) => {
      await turn.start();
      await new Promise(() => {});
    };
    const crashed = await startWorkerTask(core, workspaceId, owner);
    await workerTurn(host, crashed);

    await host.disconnect();
    const dataRoot = core.dataRoot;
    await core.kill();

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const afterRestart = await readTask(restarted, crashed, owner);
    expect(afterRestart.status).toBe('failed');

    // Reconnect the same Host: lingering Sandbox must be cleaned up and no second Worker launched.
    await host.connect();
    await eventually(
      'lingering Sandbox stopped after restart',
      async () => {
        const open = await listOpenExecutionSandboxesOffMain(dataRoot);
        return open.length === 0 ? true : undefined;
      },
      host
    );
    expect(host.turns).toHaveLength(3);
    await host.disconnect();
    await restarted.stop();
  });

  it('runs a queued Worker Turn once after Core crashes before any Worker launches', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    await host.disconnect();

    const queued = await startWorkerTask(core, workspaceId, owner, 'Run after restart.');
    const dataRoot = core.dataRoot;
    await core.kill();

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    const ended = await endOfTask(restarted, host, queued, owner);
    expect(ended.status).toBe('completed');
    expect(host.turns).toHaveLength(1);
    expect(host.turns[0]?.input).toBe('Run after restart.');

    await host.disconnect();
    await restarted.stop();
  });

  it('handles exact repeat of execution.turn.claim without duplicating ownership', async () => {
    const { core, host } = await openBeforeTheHost(seed);
    const { workspaceId, owner } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Claim idempotency', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const turnId = `tu_01960000-0000-7000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const requestId = randomUUID();
    const claimInput = {
      workspaceId,
      threadId,
      turnId,
      requestId,
      inputId: `it_01960000-0000-7000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      inputDigest: 'a'.repeat(64),
      requestedAgentId: WORKER_AGENT,
      profileRef: null,
      modelId: 'smart',
      triggerActor: { kind: 'user' as const, id: owner.userId },
      serverAdminTokenId: null,
      credentialRef: null,
      backendId: 'openshell',
    };

    const first = await claimWorkerTurnOffMain(core.dataRoot, claimInput);
    expect(first.status).toBe('claimed');
    const second = await claimWorkerTurnOffMain(core.dataRoot, claimInput);
    expect(second.status).toBe('already-owned');
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.launchId).toBe(first.launchId);

    await host.disconnect();
    await core.stop();
  });
});
