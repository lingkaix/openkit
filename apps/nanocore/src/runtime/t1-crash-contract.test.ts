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
  readDurableOriginalCommitByKey,
  type readDurableOriginalCommitByRequestId,
} from '../storage/lifecycle-commit-p03.js';
import { readStoppedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  readT1CrashAttempt,
  readT1CrashHistory,
  readT1CrashMember,
  readT1CrashWorkspaceCut,
} from '../test-support/t1-crash-member.js';

type T1CrashCut = 'reserved' | 'J2 reply lost' | 'carried';
type RetireReplyCut = { attemptId: string; mode: 'hold' | 'observe' };

async function bootT1CrashRoot(
  root: string,
  ids: { workspaceId: string; threadId: string; turnId: string },
  retire?: RetireReplyCut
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
  const args = ['--import', 'tsx'];
  if (retire) {
    env.OPENKIT_TEST_J2_CRASH_ATTEMPT = retire.attemptId;
    env.OPENKIT_TEST_J2_CRASH_REPLY = retire.mode;
    args.push(
      '--import',
      fileURLToPath(new URL('../test-support/t1-crash-j2-cut.mjs', import.meta.url))
    );
  }
  const child = spawn(process.execPath, [...args, 'src/index.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env,
    stdio: retire ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let output = '';
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk}`.slice(-8000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  let held = false;
  try {
    if (retire) {
      const [reply] = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(65_000) }),
        exited.then(() => {
          throw new Error(`Core exited before the exact J2 reply:\n${output}`);
        }),
      ]);
      expect(reply).toEqual({
        ...retire,
        status: 'ok',
        operation: 'nanohost-owner',
        result: { kind: 'harness-turn-lifecycle', value: 'settled' },
      });
      if (retire.mode === 'hold') {
        expect(output).not.toMatch(/App server is running/);
        held = true;
        return null;
      }
    }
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
      body: JSON.stringify({
        workspaceId: ids.workspaceId,
        threadId: ids.threadId,
        turnId: ids.turnId,
      }),
    });
    const body: unknown = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    const exit = await exited;
    if (held) expect(exit).toEqual([null, 'SIGKILL']);
  }
}

it.each(['reserved', 'J2 reply lost', 'carried'] as const)(
  'L0/J2: SIGKILL of Core at the %s boundary preserves exact participant disposition',
  async (cut: T1CrashCut) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-t1-crash-'));
    const marker = join(root, 't1-crash-cut.json');
    const require = createRequire(import.meta.url);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPENKIT_TEST_T1_CRASH_ROOT: root,
      OPENKIT_TEST_T1_CRASH_CUT: cut === 'carried' ? 'carried' : 'reserved',
    };
    delete env.VITEST;
    delete env.VITEST_WORKER_ID;
    delete env.VITEST_POOL_ID;
    const child = spawn(
      process.execPath,
      [
        join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs'),
        'run',
        fileURLToPath(new URL('./worker-first-release-faults.test.ts', import.meta.url)),
        // Forks run the production test fixture on the main thread of a Core process.
        '--pool=forks',
        '--maxWorkers=1',
        '-t',
        'stages the T1 subprocess fault boundary',
      ],
      {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const exited = once(child, 'exit');
    let output = '';
    const collect = (chunk: Buffer) => {
      output = `${output}${chunk}`.slice(-5000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const killCore = async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        process.kill(-child.pid, 'SIGKILL');
      return await exited;
    };
    try {
      await vi.waitFor(() => expect(existsSync(marker), output).toBe(true), { timeout: 95_000 });
      const saved = JSON.parse(readFileSync(marker, 'utf8')) as {
        attemptId: string;
        turnId: string;
        threadId: string;
        workspaceId: string;
        member: ReturnType<typeof readT1CrashMember>;
        t1: ReturnType<typeof readDurableOriginalCommitByRequestId>;
      };
      expect(await killCore()).toEqual([null, 'SIGKILL']);
      const retained = async () =>
        await readStoppedTestNanoHost({ dataRoot: root }, (sqlite) => ({
          member: readT1CrashMember(sqlite, saved.attemptId),
          cover: readDurableOriginalCommitByKey(
            sqlite,
            `participant-close:${saved.member.participantId}:J2`
          ),
          neverSent: readDurableOriginalCommitByKey(
            sqlite,
            `participant-never-sent:${saved.member.launchRef}`
          ),
        }));
      expect(await retained()).toEqual({ member: saved.member, neverSent: null, cover: null });
      const history = () => readT1CrashHistory(root, saved, saved.t1?.originalKey);
      const loseJ2Reply = cut === 'J2 reply lost';
      let committedWithoutReply: ReturnType<typeof retained> | undefined;
      if (loseJ2Reply) {
        expect(
          await bootT1CrashRoot(root, saved, { attemptId: saved.attemptId, mode: 'hold' })
        ).toBeNull();
        committedWithoutReply = await retained();
        expect(committedWithoutReply).toMatchObject({
          member: { state: 'disposed', operationId: null },
          cover: { committedState: 'Disposed' },
          neverSent: { committedState: 'NeverSent' },
        });
        expect(readT1CrashWorkspaceCut(root, saved)).toEqual({ status: 'Queued', receipt: null });
        expect(readT1CrashAttempt(root, saved.attemptId)).toMatchObject({
          phase: 'closing',
          terminalCause: 'restart-interrupted',
          deadline: null,
        });
        expect(() => readT1CrashAttempt(root, saved.attemptId, 'runtime.launch')).toThrow();
      }
      const product = await bootT1CrashRoot(
        root,
        saved,
        loseJ2Reply ? { attemptId: saved.attemptId, mode: 'observe' } : undefined
      );
      if (committedWithoutReply) expect(await retained()).toEqual(committedWithoutReply);
      expect(readT1CrashAttempt(root, saved.attemptId).phase).not.toBe('open');
      expect(() => readT1CrashAttempt(root, saved.attemptId, 'runtime.launch')).toThrow();
      const after = await retained();
      expect(after.member).toMatchObject({
        participantId: saved.member.participantId,
        launchRef: saved.member.launchRef,
      });
      const afterHistory = history();
      const { terminal, t1, t1ForTurn } = afterHistory;
      if (cut !== 'carried') {
        // SC-44 allows either T2 or T3. Inspect the canonical edge, not its public label.
        expect.soft(terminal).toHaveLength(1);
        if (terminal[0]) {
          expect
            .soft(`${terminal[0].edge}:${terminal[0].state}`)
            .toMatch(/^(T2:Failed|T3:Cancelled)$/);
          expect.soft(product).toMatchObject({ id: saved.turnId, status: terminal[0].status });
        }
        expect.soft(after.member).toMatchObject({ state: 'disposed', operationId: null });
        expect.soft(after.neverSent).toMatchObject({ committedState: 'NeverSent' });
        if (after.neverSent)
          expect(JSON.parse(after.neverSent.intentJson)).toMatchObject({
            participantId: saved.member.participantId,
            incarnationId: saved.member.incarnationId,
            runOccurrenceId: saved.attemptId,
            launchRef: saved.member.launchRef,
            sequence: saved.member.sequence,
          });
        expect.soft(after.cover).toMatchObject({ committedState: 'Disposed' });
        if (after.cover && after.neverSent)
          expect(JSON.parse(after.cover.intentJson)).toMatchObject({
            coverRef: {
              kind: 'never-sent',
              originalKey: after.neverSent.originalKey,
              digest: after.neverSent.receiptDigest,
            },
          });
        expect(t1ForTurn).toBeUndefined();
      } else {
        expect(['claimed', 'closing']).toContain(after.member.state);
        expect(after.member.operationId).toBe(saved.member.operationId);
        expect(after.cover).toBeNull();
        expect(after.neverSent).toBeNull();
        expect(t1).toEqual(saved.t1);
        expect(product).toMatchObject({ id: saved.turnId, status: 'interrupted' });
      }
      expect(await bootT1CrashRoot(root, saved)).toEqual(product);
      expect(await retained()).toEqual(after);
      expect(history()).toEqual(afterHistory);
    } finally {
      await killCore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  320_000
);
