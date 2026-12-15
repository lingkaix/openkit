// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import {
  readC4StoppedFacts,
  runC5EndToEndGateT5K4Witness,
  type SavedT1BindCrashCut,
  stageT1BindCrashSubprocess,
  verifyC4PostBootWarmReuse,
} from '../test-support/t1-bind-k4-support.js';

const bindCrashChildRoot = process.env.OPENKIT_TEST_T1_BIND_CRASH_ROOT;

async function bootCoreOnRoot(
  root: string,
  ids: { workspaceId: string; threadId: string; turnId: string }
) {
  const port = await new Promise<number>((resolve, reject) => {
    const socket = createTcpServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      socket.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('No TCP port'))
      );
    });
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENKIT_CORE_MODE: 'local',
    OPENKIT_BIND_HOST: '127.0.0.1',
    OPENKIT_DATA_ROOT: root,
    PORT: String(port),
  };
  delete env.VITEST;
  delete env.BETTER_AUTH_SECRET;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let output = '';
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk}`.slice(-8000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  try {
    await vi.waitFor(
      () => {
        expect(child.exitCode, output).toBeNull();
        expect(output).toMatch(/App server is running on http:\/\//);
      },
      { timeout: 65_000 }
    );
    const response = await fetch(`http://127.0.0.1:${port}/api/app/operations/turn.read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ids),
    });
    const body: unknown = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

if (bindCrashChildRoot) {
  it('stages the C4 pre-T1 BIND subprocess fault boundary', async () => {
    await stageT1BindCrashSubprocess(bindCrashChildRoot);
  }, 120_000);
} else {
  it('L0/D3/D4/T1 (C4): SIGKILL of Core between BIND and T1 releases the dead run binding on boot and preserves warm reuse', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-t1-c4-bind-crash-'));
    const marker = join(root, 't1-bind-crash-cut.json');
    const require = createRequire(import.meta.url);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPENKIT_TEST_T1_BIND_CRASH_ROOT: root,
    };
    delete env.VITEST;
    delete env.VITEST_WORKER_ID;
    delete env.VITEST_POOL_ID;
    const child = spawn(
      process.execPath,
      [
        join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs'),
        'run',
        fileURLToPath(import.meta.url),
        '--pool=forks',
        '--maxWorkers=1',
        '-t',
        'stages the C4 pre-T1 BIND subprocess fault boundary',
      ],
      {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const exited = once(child, 'exit');
    let output = '';
    const collect = (chunk: Buffer) => {
      output = `${output}${chunk}`.slice(-6000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let stagePid: number | undefined;
    const killCore = async () => {
      if (stagePid !== undefined) {
        try {
          process.kill(stagePid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return await exited;
    };
    try {
      await vi.waitFor(() => expect(existsSync(marker), output).toBe(true), { timeout: 95_000 });
      const saved = JSON.parse(readFileSync(marker, 'utf8')) as SavedT1BindCrashCut;
      stagePid = saved.pid;
      await killCore();

      const beforeBoot = await readC4StoppedFacts(root, saved);
      expect(beforeBoot.history.t1ForTurn).toBeUndefined();
      expect(beforeBoot.native.bindReceipt).toMatchObject({ committedState: 'Claimed' });
      expect(beforeBoot.native.participant).toMatchObject({
        participantId: saved.participantId,
        state: 'claimed',
        attemptId: saved.attemptId,
        runOccurrenceId: saved.attemptId,
      });

      const product = await bootCoreOnRoot(root, {
        workspaceId: saved.workspaceId,
        threadId: saved.threadId,
        turnId: saved.turnId,
      });
      const afterBoot = await readC4StoppedFacts(root, saved);
      expect(afterBoot.launchRejected).toBe(true);
      expect(afterBoot.history.t1ForTurn).toBeUndefined();
      // Pre-T1 loss settles by T2 or T3, never post-T1 interrupted, and keeps the survivor Claimed.
      expect(afterBoot.history.terminal).toHaveLength(1);
      expect(
        `${afterBoot.history.terminal[0]?.edge}:${afterBoot.history.terminal[0]?.state}`
      ).toMatch(/^(T2:Failed|T3:Cancelled)$/);
      expect(product).toMatchObject({
        id: saved.turnId,
        status: afterBoot.history.terminal[0]?.status,
      });
      expect(afterBoot.native.j2Cover).toBeNull();
      expect(afterBoot.native.neverSent).toBeNull();
      expect(afterBoot.native.participant).toMatchObject({
        participantId: saved.participantId,
        state: 'claimed',
        sandboxState: 'open',
        sandboxDrainState: 'accepting',
      });
      // Boot must release the unused pre-T1 BIND so the survivor is not held by a closing dead attempt.
      expect.soft(afterBoot.attempt.phase).toBe('closed');
      expect.soft(afterBoot.native.bindSession?.state).toBe('cleaned');

      const warmReuse = await verifyC4PostBootWarmReuse(root, saved);
      expect(warmReuse).toMatchObject({
        turnStatus: 'completed',
        creates: 0,
        deletes: 0,
        adoptionPolls: 1,
        thirdBind: {
          bindReceipt: { committedState: 'Claimed', requestId: warmReuse.thirdAttemptId },
          member: {
            participantId: saved.participantId,
            incarnationId: saved.incarnationId,
            state: 'claimed',
            runOccurrenceId: warmReuse.thirdAttemptId,
          },
        },
      });
    } finally {
      await killCore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);

  it('T1/K4/Gate/T5 (C5): end-to-end Gate and T5 requeue admits a distinct Native run while K4 parent stop blocks post-T5 T1 and launch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-t1-c5-gate-t5-k4-'));
    try {
      const result = await runC5EndToEndGateT5K4Witness(root);

      // Arm A: T1 (#1) -> T4 (Waiting) -> Goal Gate approved -> T5 (Queued) -> Native T1 (#2) -> T9 (Completed)
      expect(result.armA.finalStatus).toBe('completed');
      const armAT1s = result.armA.commits.filter((c) => c.edge === 'T1');
      expect(armAT1s).toHaveLength(2);
      expect(result.armA.commits.filter((c) => c.edge !== null).map((c) => c.edge)).toEqual([
        'T1',
        'T4',
        'T5',
        'T1',
        'T9',
      ]);
      expect(
        result.armA.commits.some((c) => c.key === `turn-session-report:${result.attemptA2}`)
      ).toBe(true);
      const firstRun = JSON.parse(armAT1s[0]!.intent) as { runOccurrenceId: string };
      const secondRun = JSON.parse(armAT1s[1]!.intent) as {
        runOccurrenceId: string;
        sandboxAdmission?: { attemptId: string };
      };
      expect(secondRun.runOccurrenceId).toBe(result.attemptA2);
      expect(secondRun.runOccurrenceId).not.toBe(firstRun.runOccurrenceId);
      expect(secondRun.sandboxAdmission?.attemptId).toBe(result.attemptA2);
      expect(result.armA.threadBinding).toMatchObject({ currentRun: result.attemptA2 });
      expect(result.armA.nativeParticipant).toMatchObject({
        runOccurrenceId: result.attemptA2,
      });

      // Arm C: Pending Goal Gate (Goal == Blocked) refuses post-T5 T1 and Host launch (settles pre-T1 via T2)
      expect(result.armC.rejected).toBe(true);
      expect(result.armC.commits.filter((c) => c.edge === 'T1')).toHaveLength(1);
      expect(result.armC.commits.map((c) => c.edge)).toEqual(['T1', 'T4', 'T5', 'T2']);
      expect(result.armC.attemptDisposition).not.toBe('accepted');
      expect(result.armC.threadBinding?.currentRun ?? null).not.toBe(result.attemptC2);

      // Arm B: T1 (#1) -> T4 (Waiting) -> T5 (Queued), then K4 (Blocked -> Stopping) refuses Native T1 (#2) and launch
      expect(result.armB.k4Receipt).toMatchObject({
        edgeId: 'K4',
        committedState: 'Stopping',
      });
      expect(result.armB.taskState).toBe('Stopping');
      expect(result.armB.rejected).toBe(true);
      expect(result.armB.commits.filter((c) => c.edge === 'T1')).toHaveLength(1);
      expect(result.armB.commits.map((c) => c.edge)).toEqual(['T1', 'T4', 'T5']);
      expect(result.armB.nativeParticipant).toBeUndefined();
      expect(result.armB.attemptDisposition).not.toBe('accepted');
      expect(result.armB.threadBinding?.currentRun ?? null).not.toBe(result.attemptB2);
      expect(result.transcriptCount).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
}
