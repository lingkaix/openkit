// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import type { AttentionListRow } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import { withNotebookGate } from '../knowledge/notebook-gate.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  type Core,
  copyRoot,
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
import { openRuntimeConfig, selectPinnedTurnConfigRefs } from '../test-support/runtime-config.js';
import { admitStartedTurn } from '../turns/turn-commands.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import {
  claimWorkerTurnOffMain,
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
  updateWorkerAttemptOffMain,
} from './execution-turn-storage-ops.js';
import { createWorkerHarnessBroker } from './worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';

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
    expect(host.turns[0]?.input).toMatch(
      /\n\nThe request of the person:\nRun inference and reply\.$/
    );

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
      ).evidenceBundles.filter(
        (bundle: { turnId: string; sourceKind: string }) =>
          bundle.turnId === turnId && bundle.sourceKind === 'worker-transcript'
      );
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
      runtimeEvidence
        .filter((record: { phase: string }) => record.phase === 'transcript-collection')
        .map((record: Record<string, unknown>) => [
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
    await host.disconnect();
    await core.stop();
  });

  it('does not request recovery during live placement or a normal Sandbox stop', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    let placing = false;
    host.mayOpenSandbox = () => {
      placing = true;
      return false;
    };
    host.stops = false;
    host.worker = completeTurn;
    const task = await startWorkerTask(core, workspaceId, owner);
    const recovery = async () => {
      const { items } = ok(await core.call('attention.list', { workspaceId }, owner.session));
      return items.filter(
        (row: AttentionListRow) =>
          row.turnId === task.turnId && row.source.type === 'execution_attempt'
      );
    };
    await eventually('Host asked to create the Sandbox', async () => placing || undefined, host);
    expect(await recovery()).toEqual([]);
    host.mayOpenSandbox = () => true;
    await eventually(
      'Core waiting for stop proof',
      async () => {
        const sandboxes = await listOpenExecutionSandboxesOffMain(core.dataRoot);
        return sandboxes.find(
          (sandbox) => sandbox.turnId === task.turnId && sandbox.stopDeadlineAt
        );
      },
      host
    );
    expect(await recovery()).toEqual([]);
    host.stops = true;
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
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
    expect(host.turns[0]?.input).toMatch(/\n\nThe request of the person:\nRun after restart\.$/);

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
      workspaceRoots: [],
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
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId, third.turnId]);
    expect(host.turns[0]?.input).toMatch(/\n\nThe request of the person:\nTask one\.$/);
    expect(host.turns[1]?.input).toMatch(/\n\nThe request of the person:\nTask three\.$/);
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
      host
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
      host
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
        const open = await listOpenWorkerAttemptsOffMain(core.dataRoot);
        const row = open.find((attempt) => attempt.turnId === acceptedTurnId);
        return row?.phase === 'open' && row.disposition === 'not_accepted' ? true : undefined;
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
        const row = (await listOpenWorkerAttemptsOffMain(core.dataRoot)).find(
          (attempt) =>
            attempt.threadId === scheduled.threadId &&
            attempt.phase === 'open' &&
            attempt.disposition === 'not_accepted'
        );
        if (!row) return undefined;
        claimed = {
          attemptId: row.attemptId,
          queueEntryId: row.queueEntryId,
          turnId: row.turnId,
        };
        return true;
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

  it('waits for an admitted counted context-preparation Workspace write to settle before stop resolves, then closes storage strictly with no late placement', async () => {
    seed.needHost();
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const { workspaceId, owner } = seed.team;
    const runtimeConfig = await openRuntimeConfig({ dataRoot });

    const target = await readNanoHostRuntimeTargetOffMain(dataRoot);
    expect(target).toBeTruthy();
    const agent = runtimeConfig.current().agentManifests.find((item) => item.id === WORKER_AGENT);
    expect(agent && agent.runtime.kind !== 'assistant').toBe(true);
    const workerImage = agent!.runtime.kind !== 'assistant' ? agent!.runtime.image : null;
    const pinnedDigest =
      workerImage?.kind === 'reference' && /^sha256:[0-9a-f]{64}$/.test(workerImage.ref)
        ? workerImage.ref
        : null;
    const imageEnv = await readWorkerImageEnvironmentOffMain(dataRoot, {
      imageDigest: pinnedDigest,
      inputDigest: commandInputHash(materializeRuntimeImage(workerImage!)),
      mode: 'defaults',
    });
    expect(imageEnv.defaults).toBeTruthy();

    const now = new Date().toISOString();
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: target!.targetId,
      identityId: target!.identityId,
      deploymentId: target!.deploymentId,
      observedAt: now,
    });
    const connectionGeneration = target!.connectionGeneration + 1;
    const physicalEpoch = allocateEntityId('hepoch');
    const receiptStoreId = target!.receiptStoreId ?? '0'.repeat(64);
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: target!.targetId,
      identityId: target!.identityId,
      deploymentId: target!.deploymentId,
      connectionGeneration,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch,
      receiptStoreId,
      hostSequence: 1,
      observedAt: now,
      slotCount: 2,
    });

    const layout: WorkerStorageLayout = {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };
    const readiness = {
      targetId: target!.targetId,
      deploymentId: target!.deploymentId,
      physicalEpoch,
      receiptStoreId,
      connectionGeneration,
      transportRevision: 6,
      readySince: now,
      maxSlots: 2,
      supportedFeatures: [],
    };
    const gateway = {
      dispatcher: {} as never,
      providerCredentialConfigured: () => true,
      observeSupply: async () => ({
        providerCredentialConfigured: () => true,
        subscriptionAccounts: undefined,
      }),
      workerMcpGateway: {
        listServersForWorkspace: async () => [],
      },
    } as unknown as GatewayModule;
    const broker = createWorkerHarnessBroker({
      dataRoot,
      gateway,
      runtimeConfig,
      readWorkerAdmission: async () => null,
      onRawOutputStop: async () => {},
    });
    const startSandboxObjectSpy = vi.fn(async () => {
      throw new Error('Must not place a Sandbox after shutdown.');
    });
    const shutdown = new AbortController();
    const runner = createWorkerTurnRunner({
      dataRoot,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      hosts: {
        readCurrentReadiness: () => readiness,
        watchEpochEnd: () => () => {},
        objectExchange: {
          waitForSessionReady: async () => {},
          startSandboxObject: startSandboxObjectSpy,
          stopSandboxObject: vi.fn(async () => {}),
        },
      } as unknown as HostsCoreModule,
      gateway,
      runtimeConfig,
      runtimeEffects: {
        inspectImage: vi.fn(async () => ({
          imageDigest: imageEnv.defaults!.imageDigest,
          layout,
          layoutDigest: workerStorageLayoutDigest(layout),
          environmentDefaults: {
            defaultsDigest: imageEnv.defaults!.defaultsDigest,
            values: imageEnv.defaults!.values,
          },
        })),
        inspectStorage: vi.fn(),
      },
      broker,
      vault: {} as never,
      shutdown: shutdown.signal,
    });

    await runner.recover();
    runner.start();

    const events: string[] = [];
    let inWorkspaceStarted = false;
    let markInWorkspaceEntered!: () => void;
    const inWorkspaceEntered = new Promise<void>((resolve) => {
      markInWorkspaceEntered = resolve;
    });
    let markInWorkspaceSettled!: () => void;
    const inWorkspaceSettled = new Promise<void>((resolve) => {
      markInWorkspaceSettled = resolve;
    });
    let releaseGate!: () => void;
    const gateReleased = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const client = getCoreStorageClient(dataRoot);
    const originalInWorkspace = client.inWorkspace.bind(client);
    const inWorkspaceSpy = vi.spyOn(client, 'inWorkspace').mockImplementation((wsId, fn, opts) =>
      originalInWorkspace(
        wsId,
        async () => {
          const tracked = wsId === workspaceId && !inWorkspaceStarted;
          if (tracked) {
            inWorkspaceStarted = true;
            events.push('counted-write-admitted');
            markInWorkspaceEntered();
          }
          try {
            return await fn();
          } finally {
            if (tracked) {
              events.push('counted-write-settled');
              markInWorkspaceSettled();
            }
          }
        },
        opts
      )
    );

    // Hold only the owner notebook gate (without entering inWorkspace from the test) so the
    // runner's context-preparation Knowledge initialization enters its counted Workspace scope
    // and waits deterministically until released.
    const gatePromise = withNotebookGate(
      dataRoot,
      { kind: 'workspace', workspaceId },
      () => gateReleased
    );

    try {
      const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
      const ts = new Date().toISOString();
      const thread = await createThread(scope, {
        id: allocateEntityId('th'),
        owner: { kind: 'workspace' as const, workspaceId },
        name: 'Context stop witness',
        preview: 'Context stop witness',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: ts,
        updatedAt: ts,
      } as never);
      const requestId = randomUUID();
      const { turn } = await admitStartedTurn(scope, 'turn.start', {
        requestId,
        threadId: thread.id,
        actor: { kind: 'user', id: owner.userId },
        authentication: null,
        choices: {},
        facts: {
          text: 'Prepare context during shutdown',
          agentId: WORKER_AGENT,
          agentProfileId: null,
          configVersion: runtimeConfig.current().version,
          captureCoverage: { scope: 'server', value: 'on' },
          configRefs: selectPinnedTurnConfigRefs(runtimeConfig, {
            workspaceId,
            userId: owner.userId,
            agentId: WORKER_AGENT,
          }),
        },
      });
      await runner.turnExecution.begin(
        { workspaceId, threadId: thread.id, turnId: turn.id },
        {
          requestId,
          modelId: null,
          storageChoice: null,
          credential: null,
          serverAdminTokenId: null,
        }
      );

      // Step 1: context-preparation Workspace write is actually admitted and counted inside inWorkspace.
      await inWorkspaceEntered;

      // Step 2: shutdown is requested while the counted write is still held, and stop() must stay pending.
      let stopResolved = false;
      events.push('stop-requested');
      shutdown.abort();
      const stopPromise = runner.stop().then(() => {
        stopResolved = true;
        events.push('stop-resolved');
      });
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(stopResolved).toBe(false);

      // Step 3 & 4: release the notebook gate; counted work settles inside its scope before stop() resolves.
      releaseGate();
      await gatePromise;
      await inWorkspaceSettled;
      await stopPromise;
      expect(stopResolved).toBe(true);
      expect(events).toEqual([
        'counted-write-admitted',
        'stop-requested',
        'counted-write-settled',
        'stop-resolved',
      ]);

      // Step 5: strict storage close (no drain relaxation) succeeds immediately and no placement occurred.
      await expect(shutdownCoreStorageClient(dataRoot)).resolves.toBeUndefined();
      expect(startSandboxObjectSpy).not.toHaveBeenCalled();
      const openAttempts = await listOpenWorkerAttemptsOffMain(dataRoot);
      expect(openAttempts).toHaveLength(1);
      expect(openAttempts[0]).toMatchObject({
        turnId: turn.id,
        phase: 'open',
        disposition: 'not_accepted',
        bindingRef: null,
        operationId: null,
      });
      expect(await listOpenExecutionSandboxesOffMain(dataRoot)).toEqual([]);
    } finally {
      inWorkspaceSpy.mockRestore();
      releaseGate();
      shutdown.abort();
      await gatePromise.catch(() => {});
      if (inWorkspaceStarted) await inWorkspaceSettled;
      await runner.stop().catch(() => {});
      await shutdownCoreStorageClient(dataRoot, { drain: true }).catch(() => {});
    }
  });
});
