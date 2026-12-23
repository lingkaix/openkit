// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import {
  claimWorkerTurnOffMain,
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
  updateWorkerAttemptOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { coreDbPath } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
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
  scheduleWork,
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
    expect(host.turns[0]?.input).toMatch(/^Run inference and reply\.\n\n/);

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
    const evidenceOf = async (turnId: string) =>
      ok(
        await core.call('evidence.bundle-list', { workspaceId }, owner.session)
      ).evidenceBundles.filter((bundle: { turnId: string }) => bundle.turnId === turnId);
    const digest = createHash('sha256').update('{broken json\n').digest('hex');
    expect(await evidenceOf(corrupt.turnId)).toMatchObject([
      {
        sourceKind: 'worker-transcript',
        importStatus: 'quarantined',
        contentDigests: [`sha256:${digest}`, `sha256:${digest}`],
      },
    ]);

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
    expect(partialEnded).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_collection_failed' },
    });
    // The transcript itself was right, whatever happened to the files of the Workspace.
    expect(await evidenceOf(partial.turnId)).toMatchObject([
      { threadId: partial.threadId, importStatus: 'verified', rawEvidenceRefs: [] },
    ]);
    const { runtimeEvidence } = ok(
      await core.call('evidence.runtime-list', { workspaceId }, owner.session)
    );
    expect(
      runtimeEvidence.map((record: Record<string, unknown>) => [
        record.turnId,
        record.phase,
        record.outcome,
        record.errorCode,
      ])
    ).toEqual([
      [corrupt.turnId, 'transcript-collection', 'failed', 'worker_transcript_invalid'],
      [partial.turnId, 'transcript-collection', 'succeeded', null],
    ]);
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
    const { workspaceId, owner, member } = seed.team;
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

    // Now test interrupt waiting for Worker confirmation, plus real end-to-end recovery.worker-list & recovery.checkpoint-retry.
    let markInterruptStarted!: () => void;
    const interruptWorkerStarted = new Promise<void>((resolve) => {
      markInterruptStarted = resolve;
    });
    let releaseInterrupt!: () => void;
    const allowInterruptConfirm = new Promise<void>((resolve) => {
      releaseInterrupt = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      markInterruptStarted();
      await allowInterruptConfirm;
      accepted(await turn.finish(CANCELLED));
    };
    const interrupted = await startWorkerTask(core, workspaceId, owner);
    await workerTurn(host, interrupted);
    await interruptWorkerStarted;

    // While running (live attempt), recovery.worker-list MUST NOT emit an interrupted_worker_state row
    // and recovery.checkpoint-retry MUST refuse 409 worker_recovery_stale (live/adopted).
    const liveList = ok(await core.call('recovery.worker-list', {}, owner.session)) as {
      readonly items: readonly unknown[];
    };
    expect(liveList.items).toEqual([]);
    const liveRetryReq = randomUUID();
    const liveRetry = await core.call(
      'recovery.checkpoint-retry',
      {
        workspaceId,
        threadId: interrupted.threadId,
        turnId: interrupted.turnId,
        requestId: liveRetryReq,
      },
      owner.session,
      liveRetryReq
    );
    expect(liveRetry.status).toBe(409);
    expect(liveRetry.body).toMatchObject({ code: 'worker_recovery_stale' });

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

    // After confirmed Worker cancellation + clean Sandbox/backend closeout, recovery.worker-list
    // emits the interrupted row with retry choice, and recovery.checkpoint-retry releases it once.
    const afterList = ok(await core.call('recovery.worker-list', {}, owner.session)) as {
      readonly items: readonly {
        readonly kind: string;
        readonly turnId: string;
        readonly choices: readonly { readonly kind: string }[];
      }[];
    };
    expect(afterList.items).toHaveLength(1);
    expect(afterList.items[0]).toMatchObject({
      kind: 'interrupted_worker_state',
      turnId: interrupted.turnId,
    });
    expect(afterList.items[0]?.choices.some((c) => c.kind === 'retry')).toBe(true);

    const retryReq = randomUUID();
    const released = ok(
      await core.call(
        'recovery.checkpoint-retry',
        {
          workspaceId,
          threadId: interrupted.threadId,
          turnId: interrupted.turnId,
          requestId: retryReq,
        },
        owner.session,
        retryReq
      )
    );
    expect(released).toEqual({ outcome: 'released_for_retry', turnId: interrupted.turnId });
    expect(
      (ok(await core.call('recovery.worker-list', {}, owner.session)) as { items: unknown[] }).items
    ).toEqual([]);

    // Exact replay by same person before expiry succeeds; another eligible member reusing same requestId refuses 409.
    expect(
      ok(
        await core.call(
          'recovery.checkpoint-retry',
          {
            workspaceId,
            threadId: interrupted.threadId,
            turnId: interrupted.turnId,
            requestId: retryReq,
          },
          owner.session,
          retryReq
        )
      )
    ).toEqual(released);
    const peerBeforeExpiry = await core.call(
      'recovery.checkpoint-retry',
      {
        workspaceId,
        threadId: interrupted.threadId,
        turnId: interrupted.turnId,
        requestId: retryReq,
      },
      member.session,
      retryReq
    );
    expect(peerBeforeExpiry.status).toBe(409);
    expect(peerBeforeExpiry.body).toMatchObject({ code: 'worker_recovery_stale' });

    // Expire receipt across a Core restart: owner still replays 200, different member still refuses 409.
    const dataRoot = core.dataRoot;
    await host.disconnect();
    await core.stop();
    const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    await shutdownAllCoreStorageClients();
    const wsDb = new Database(wsTarget.dbPath);
    try {
      wsDb
        .prepare(
          `UPDATE idempotency_requests
           SET created_at = '2020-01-01T00:00:00.000Z', expires_at = '2020-01-08T00:00:00.000Z'
           WHERE request_id = ?`
        )
        .run(retryReq);
    } finally {
      wsDb.close();
    }
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    expect(
      ok(
        await restarted.call(
          'recovery.checkpoint-retry',
          {
            workspaceId,
            threadId: interrupted.threadId,
            turnId: interrupted.turnId,
            requestId: retryReq,
          },
          owner.session,
          retryReq
        )
      )
    ).toEqual(released);
    const peerAfterExpiry = await restarted.call(
      'recovery.checkpoint-retry',
      {
        workspaceId,
        threadId: interrupted.threadId,
        turnId: interrupted.turnId,
        requestId: retryReq,
      },
      member.session,
      retryReq
    );
    expect(peerAfterExpiry.status).toBe(409);
    expect(peerAfterExpiry.body).toMatchObject({ code: 'worker_recovery_stale' });
    await restarted.stop();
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
    expect(afterRestart.status).toBe('interrupted');
    expect(afterRestart.error).toMatchObject({ code: 'worker_outcome_unknown' });
    // Unknown-outcome crash is NOT eligible for clean checkpoint retry (A3).
    const crashedList = ok(await restarted.call('recovery.worker-list', {}, owner.session)) as {
      readonly items: readonly unknown[];
    };
    expect(crashedList.items).toEqual([]);
    const crashedRetryReq = randomUUID();
    const crashedRetry = await restarted.call(
      'recovery.checkpoint-retry',
      {
        workspaceId,
        threadId: crashed.threadId,
        turnId: crashed.turnId,
        requestId: crashedRetryReq,
      },
      owner.session,
      crashedRetryReq
    );
    expect(crashedRetry.status).toBe(409);
    expect(crashedRetry.body).toMatchObject({ code: 'recovery_required' });

    // Reconnect the same Host: its proof gives the Sandbox back, and the crashed Turn does not run again.
    await host.connect();
    await expect
      .poll(async () => (await listOpenExecutionSandboxesOffMain(dataRoot)).length, {
        timeout: 20_000,
      })
      .toBe(0);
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
    expect(host.turns[0]?.input).toMatch(/^Run after restart\.\n\n/);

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
      othersWaiting: 0,
    };

    const first = await claimWorkerTurnOffMain(core.dataRoot, claimInput);
    expect(first.status).toBe('claimed');
    const second = await claimWorkerTurnOffMain(core.dataRoot, claimInput);
    expect(second).toEqual({ ...first, status: 'already-owned' });
    // A claim that exists is also given when no other Turn can wait any more.
    const full = { ...claimInput, othersWaiting: 20 };
    expect(await claimWorkerTurnOffMain(core.dataRoot, full)).toEqual(second);

    await host.disconnect();
    await core.stop();
  });

  it('cancels a queued Turn without opening an extra Sandbox or Harness session (review2-n2-a37c4e5dc A6)', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);

    const first = await startWorkerTask(core, workspaceId, owner, 'Task one.');
    const cancelled = await startWorkerTask(core, workspaceId, owner, 'Task two cancelled.');

    ok(
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: cancelled.threadId, turnId: cancelled.turnId },
        owner.session
      )
    );
    const cancelledRead = await readTask(core, cancelled, owner);
    expect(cancelledRead.status).toBe('cancelled');

    const third = await startWorkerTask(core, workspaceId, owner, 'Task three.');

    await host.connect();
    expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, third, owner)).status).toBe('completed');

    const sessionOpens = host.commands.filter((c) => c.operation === 'session.open');
    expect(sessionOpens).toHaveLength(2);
    expect(host.turns).toHaveLength(2);
    expect(host.turns.map(({ input }) => input.split('\n\n')[0])).toEqual([
      'Task one.',
      'Task three.',
    ]);
    await eventually(
      'all execution attempts closed after queued cancel',
      async () => {
        const open = await listOpenWorkerAttemptsOffMain(core.dataRoot);
        return open.length === 0 ? true : undefined;
      },
      host
    );

    await host.disconnect();
    await core.stop();
  });

  it('refuses uncertainty on boot for a queued Turn with no durable scheduler admission (review2-n2-a37c4e5dc A4)', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    await host.disconnect();

    const unowned = await startWorkerTask(core, workspaceId, owner, 'Missing core admission.');
    const dataRoot = core.dataRoot;
    await core.stop();
    await shutdownAllCoreStorageClients();

    // Simulate crash right after Workspace Turn commit before Core scheduler admission committed.
    const coreDb = new Database(coreDbPath(dataRoot));
    try {
      coreDb
        .prepare('DELETE FROM scheduler_execution_attempts WHERE turn_id = ?')
        .run(unowned.turnId);
      coreDb
        .prepare('DELETE FROM scheduler_admission_entries WHERE turn_id = ?')
        .run(unowned.turnId);
    } finally {
      coreDb.close();
    }

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const ended = await readTask(restarted, unowned, owner);
    expect(ended.status).toBe('failed');
    expect(ended.error).toMatchObject({ code: 'core_restarted_before_launch' });

    await host.connect();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(host.turns).toHaveLength(0);

    await host.disconnect();
    await restarted.stop();
    await shutdownAllCoreStorageClients();
    const verifyCore = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const fabricated = verifyCore
        .prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries WHERE turn_id = ?')
        .get(unowned.turnId) as { count: number };
      expect(fabricated.count).toBe(0);
    } finally {
      verifyCore.close();
    }
  });

  it('reattaches a claimed scheduled Turn across Core kill/restart before Host connects (review2-n2-9f9083994 A1)', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const due = new Date(Date.now() + 1_500).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, due);

    // Wait until the Automation scan commits admission-accepted and claims the Turn while Host is offline.
    const historyOf = async (c: Core) =>
      (ok(
        await c.call('automation.history', { automationId: scheduled.automationId }, owner.session)
      ).items[0]?.record ?? null) as {
        readonly state: string;
        readonly turnId: string | null;
      } | null;
    let acceptedTurnId: string | null = null;
    await eventually(
      'scheduled occurrence accepted while Host offline',
      async () => {
        const rec = await historyOf(core);
        if (rec?.state === 'admission-accepted' && rec.turnId) {
          acceptedTurnId = rec.turnId;
          return true;
        }
        return undefined;
      },
      host,
      20_000
    );
    await eventually(
      'scheduled Turn claimed before kill',
      async () => {
        const attempts = await listOpenWorkerAttemptsOffMain(core.dataRoot);
        return attempts.some(
          (a) =>
            a.turnId === acceptedTurnId && a.phase === 'open' && a.disposition === 'not_accepted'
        )
          ? true
          : undefined;
      },
      host,
      10_000
    );

    const dataRoot = core.dataRoot;
    await core.kill();

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    const ended = await endOfTask(
      restarted,
      host,
      { workspaceId, threadId: scheduled.threadId, turnId: acceptedTurnId! },
      owner
    );
    expect(ended.status).toBe('completed');
    expect(host.turns).toHaveLength(1);
    expect(host.turns[0]?.lineage.turnId).toBe(acceptedTurnId);

    await host.disconnect();
    await restarted.stop();
  });

  it('preserves original acceptance and terminal Turn link in automation.history when owner loses launch authority before Host connects (review2-n2-9f9083994 A2)', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const due = new Date(Date.now() + 1_500).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, due);

    const historyOf = async (c: Core) =>
      (ok(
        await c.call('automation.history', { automationId: scheduled.automationId }, member.session)
      ).items[0]?.record ?? null) as {
        readonly state: string;
        readonly turnId: string | null;
        readonly publicationIssue: string | null;
        readonly schedulerStatus: string | null;
      } | null;

    let acceptedTurnId: string | null = null;
    await eventually(
      'owner schedule accepted while Host offline',
      async () => {
        const rec = await historyOf(core);
        if (rec?.state === 'admission-accepted' && rec.turnId) {
          acceptedTurnId = rec.turnId;
          return true;
        }
        return undefined;
      },
      host
    );

    // Disable the owner while the accepted occurrence waits for the Host to connect.
    ok(await core.call('user.disable', { targetUserId: owner.userId }, administrator.session));
    await host.connect();

    // Post-slot launch authority refuses launch and fails the Turn with workspace_access_denied.
    const ended = await endOfTask(
      core,
      host,
      { workspaceId, threadId: scheduled.threadId, turnId: acceptedTurnId! },
      member
    );
    expect(ended.status).toBe('failed');
    expect(ended.error).toMatchObject({ code: 'workspace_access_denied' });
    expect(host.turns).toHaveLength(0);

    // Public automation.history MUST preserve admission-accepted and the terminal Turn link (NOT pending / null!).
    const liveHistory = await historyOf(core);
    expect(liveHistory).toMatchObject({
      state: 'admission-accepted',
      turnId: acceptedTurnId,
      publicationIssue: null,
    });

    // Check the exact same public history after Core restart.
    const dataRoot = core.dataRoot;
    await host.disconnect();
    await core.stop();
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const afterRestartHistory = await historyOf(restarted);
    expect(afterRestartHistory).toMatchObject({
      state: 'admission-accepted',
      turnId: acceptedTurnId,
      publicationIssue: null,
    });
    await restarted.stop();
  });

  it('closes the proved unsubmitted attempt across kill/restart when authority is lost before Host connects so App Update stays idle (review2-n2-c154627d6 A1)', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const due = new Date(Date.now() + 1_500).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, due);

    const historyOf = async (c: Core) =>
      (ok(
        await c.call('automation.history', { automationId: scheduled.automationId }, member.session)
      ).items[0]?.record ?? null) as {
        readonly state: string;
        readonly turnId: string | null;
        readonly publicationIssue: string | null;
        readonly schedulerStatus: string | null;
      } | null;

    let acceptedTurnId: string | null = null;
    await eventually(
      'owner schedule accepted while Host offline',
      async () => {
        const rec = await historyOf(core);
        if (rec?.state === 'admission-accepted' && rec.turnId) {
          acceptedTurnId = rec.turnId;
          return true;
        }
        return undefined;
      },
      host
    );
    await eventually(
      'scheduled Turn claimed as open/not_accepted before authority loss and kill',
      async () => {
        const preflight = ok(await core.call('app-update.preflight', {}, administrator.session));
        const turnState = ok(
          await core.call(
            'turn.read',
            { workspaceId, threadId: scheduled.threadId, turnId: acceptedTurnId! },
            member.session
          )
        );
        if (turnState.status !== 'pending' && turnState.status !== 'queued') {
          throw new Error(
            `Scheduled Turn ended unexpectedly before disable: status=${String(turnState.status)} error=${JSON.stringify(turnState.error)} preflight=${JSON.stringify(preflight.counts)}`
          );
        }
        if (preflight.counts.openAttempts < 1) return undefined;
        const ro = new Database(coreDbPath(core.dataRoot), { readonly: true });
        try {
          const row = ro
            .prepare(
              `SELECT phase, disposition
               FROM scheduler_execution_attempts
               WHERE turn_id = ?`
            )
            .get(acceptedTurnId) as
            | { readonly phase: string; readonly disposition: string }
            | undefined;
          return row?.phase === 'open' && row.disposition === 'not_accepted' ? true : undefined;
        } finally {
          ro.close();
        }
      },
      host
    );

    // Disable the owner while the accepted occurrence is claimed and waiting for the Host, then kill Core.
    ok(await core.call('user.disable', { targetUserId: owner.userId }, administrator.session));
    const dataRoot = core.dataRoot;
    await core.kill();

    // First restart: connect the Host. The Turn must fail with workspace_access_denied, preserve
    // admission-accepted + failed Turn link, launch zero Workers, and leave App Update idle with 0 open attempts.
    const firstRestart = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    const ended = await endOfTask(
      firstRestart,
      host,
      { workspaceId, threadId: scheduled.threadId, turnId: acceptedTurnId! },
      member
    );
    expect(ended.status).toBe('failed');
    expect(ended.error).toMatchObject({ code: 'workspace_access_denied' });
    expect(host.turns).toHaveLength(0);
    expect(await historyOf(firstRestart)).toMatchObject({
      state: 'admission-accepted',
      turnId: acceptedTurnId,
      publicationIssue: null,
      schedulerStatus: 'admitted',
    });

    const firstPreflight = ok(
      await firstRestart.call('app-update.preflight', {}, administrator.session)
    );
    expect(firstPreflight.state).toBe('idle');
    expect(firstPreflight.counts).toMatchObject({
      runningTurns: 0,
      pendingTurns: 0,
      queuedAdmissions: 0,
      openAttempts: 0,
      closingAttempts: 0,
    });

    // Second clean restart: App Update must remain idle with zero open attempts and zero launches.
    await host.disconnect();
    await firstRestart.stop();
    const secondRestart = await startCore({ dataRoot, mode: 'server', identified: true });
    const secondPreflight = ok(
      await secondRestart.call('app-update.preflight', {}, administrator.session)
    );
    expect(secondPreflight.state).toBe('idle');
    expect(secondPreflight.counts).toMatchObject({
      runningTurns: 0,
      pendingTurns: 0,
      queuedAdmissions: 0,
      openAttempts: 0,
      closingAttempts: 0,
    });
    expect(await historyOf(secondRestart)).toMatchObject({
      state: 'admission-accepted',
      turnId: acceptedTurnId,
      publicationIssue: null,
      schedulerStatus: 'admitted',
    });
    expect(host.turns).toHaveLength(0);
    await secondRestart.stop();
  });

  it('keeps exclusion intact on close-unsubmitted-authority-denied when an attempt already accepted an external effect (review2-n2-c154627d6 A1 negative)', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const due = new Date(Date.now() + 1_500).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, due);
    let claimed: {
      readonly attemptId: string;
      readonly queueEntryId: string;
      readonly turnId: string;
    } | null = null;
    await eventually(
      'scheduled Turn claimed before marking accepted',
      async () => {
        const preflight = ok(await core.call('app-update.preflight', {}, administrator.session));
        if (preflight.counts.openAttempts < 1) return undefined;
        const ro = new Database(coreDbPath(core.dataRoot), { readonly: true });
        try {
          const row = ro
            .prepare(
              `SELECT attempt_id AS attemptId, queue_entry_id AS queueEntryId, turn_id AS turnId, phase, disposition
               FROM scheduler_execution_attempts
               WHERE thread_id = ?`
            )
            .get(scheduled.threadId) as
            | {
                readonly attemptId: string;
                readonly queueEntryId: string;
                readonly turnId: string;
                readonly phase: string;
                readonly disposition: string;
              }
            | undefined;
          if (row && row.phase === 'open' && row.disposition === 'not_accepted') {
            claimed = {
              attemptId: row.attemptId,
              queueEntryId: row.queueEntryId,
              turnId: row.turnId,
            };
            return true;
          }
          return undefined;
        } finally {
          ro.close();
        }
      },
      host
    );

    const dataRoot = core.dataRoot;
    await core.stop();
    // Mark the attempt as accepted (an external effect is now possible).
    await updateWorkerAttemptOffMain(dataRoot, {
      kind: 'accept',
      attemptId: claimed!.attemptId,
      bindingRef: 'binding_effect_possible',
      operationId: 'op_effect_possible',
      deadline: new Date(Date.now() + 60_000).toISOString(),
    });
    const refused = await updateWorkerAttemptOffMain(dataRoot, {
      kind: 'close-unsubmitted-authority-denied',
      workspaceId,
      threadId: scheduled.threadId,
      turnId: claimed!.turnId,
      queueEntryId: claimed!.queueEntryId,
      terminalCause: 'authority_denied',
      preserveReservationAsAdmitted: true,
    });
    expect(refused.phase).toBe('effect-possible');
    const stillOpen = await listOpenWorkerAttemptsOffMain(dataRoot);
    expect(stillOpen.some((a) => a.attemptId === claimed!.attemptId && a.phase === 'open')).toBe(
      true
    );
    await shutdownAllCoreStorageClients();
  });
});
