// openkit-test-platform: posix

/**
 * Pi admission qualification. Each case names the resident S1 contract it proves.
 * The host is a scripted stand-in: no network, no model, and no container.
 * A signal a wrong implementation would admit must not pass.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerAdapterResult, WorkerResidentTurnInput } from '../adapter-registry.js';
import { createPiResidentAdapter, PiAdapterError, type PiResidentBinding } from '../adapters/pi.js';

const HOST_BIN = fileURLToPath(
  new URL('../test-support/pi-qualification-host.mjs', import.meta.url)
);

interface OpRecord {
  readonly input?: string;
  readonly op: string;
  readonly prompt?: string;
  readonly status?: string;
  readonly turnId?: string;
}

interface Prepared {
  readonly root: string;
  open(): Promise<PiResidentBinding>;
  turn(prompt: string, turnId: string): WorkerResidentTurnInput;
}

const roots: string[] = [];
const sessions: PiResidentBinding[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.kill();
    await Promise.race([session.exited, delay(3_000)]);
  }
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function credential(): string {
  return randomBytes(32).toString('base64url');
}

function digestOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readOps(root: string): OpRecord[] {
  const path = join(root, 'ops.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as OpRecord);
}

async function waitMark(root: string, name: string): Promise<void> {
  const path = join(root, name);
  const started = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - started > 5_000) throw new Error(`missing host mark ${name}`);
    await delay(15);
  }
}

async function proceed(root: string): Promise<void> {
  await writeFile(join(root, 'proceed'), '1');
}

async function prepare(
  scenario: string,
  options: { readonly requestTimeoutMs?: number } = {}
): Promise<Prepared> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-qual-')));
  roots.push(root);
  const home = join(root, 'home');
  const stateRoot = join(root, 'state');
  const work = join(root, 'work');
  const turnDirectory = join(root, 'turn');
  const controlRoot = join(root, 'control');
  for (const path of [home, stateRoot, work, turnDirectory, controlRoot]) {
    await mkdir(path, { recursive: true });
  }
  vi.stubEnv('HOME', home);
  const inferenceCredential = credential();
  let capabilityCredential = credential();
  if (capabilityCredential === inferenceCredential) capabilityCredential = credential();
  const adapter = createPiResidentAdapter({
    hostCommand: [process.execPath, HOST_BIN],
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  const openInput = {
    agentSessionId: 'session-qual',
    controlRoot,
    environment: {
      HOME: home,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      PI_QUAL_DIR: root,
      PI_QUAL_NODE: process.execPath,
      PI_QUAL_SCENARIO: scenario,
      TMPDIR: root,
    },
    loopback: {
      capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
      capabilityCredential,
      inferenceBaseUrl: 'http://127.0.0.1:9/inference',
      inferenceCredential,
    },
    resumeReference: null,
    stateRoot,
  };
  return {
    root,
    async open() {
      const session = (await adapter.openSession(openInput)) as PiResidentBinding;
      sessions.push(session);
      return session;
    },
    turn(prompt: string, turnId: string): WorkerResidentTurnInput {
      const llmRoute: WorkerResidentTurnInput['llmRoute'] = {
        credentialVisibility: 'placeholder',
        endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
        id: 'logical-a',
        model: 'logical-a',
        modelParameters: {
          contextWindow: 32_000,
          inputModalities: ['text'],
          maxOutputTokens: 4_000,
          reasoning: false,
        },
        providerInstanceId: 'provider-a',
      };
      return {
        allowedLlmRoutes: [llmRoute],
        llmRoute,
        mcpServerIds: [],
        runtimeCapture: {
          captureCoverage: { scope: 'server', value: 'off' },
          credentialValues: [],
          emit: async () => undefined,
          packageSnapshotId: 'package-qual',
        },
        skillTargetPaths: [],
        turnDirectory,
        turnId,
        turnInput: prompt,
        workingDirectory: work,
      };
    },
  };
}

async function hostPid(root: string): Promise<number> {
  const started = Date.now();
  const path = join(root, 'host.pid');
  while (!existsSync(path)) {
    if (Date.now() - started > 5_000) throw new Error('missing host pid');
    await delay(15);
  }
  return Number((await readFile(path, 'utf8')).trim());
}

async function settledStatus(
  settled: Promise<WorkerAdapterResult>
): Promise<WorkerAdapterResult['status'] | 'pending' | 'rejected'> {
  return Promise.race([
    settled.then(
      (result) => result.status,
      () => 'rejected' as const
    ),
    delay(200).then(() => 'pending' as const),
  ]);
}

describe('Pi admission qualification', () => {
  it('S1 openSession positive: unopened inspect refusal admits a pending binding', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    expect(session.childState()).toBe('running');
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    expect(readOps(prep.root).some((op) => op.op === 'turn' || op.op === 'open')).toBe(false);
  }, 20_000);

  it('S1 openSession negative: a startup inspect that reports ready is refused and the host is stopped', async () => {
    const prep = await prepare('startup-ok');
    const opening = prep.open().then(
      (session) => ({ error: null, session }),
      (error: unknown) => ({
        error: error instanceof Error ? error : new Error('startup inspect failed'),
        session: null,
      })
    );
    const id = await hostPid(prep.root);
    const outcome = await opening;
    if (outcome.session) sessions.push(outcome.session);
    expect(outcome.error).toBeInstanceOf(PiAdapterError);
    expect(outcome.error?.message).toBe('Pi unopened host readiness was not proved.');
    const started = Date.now();
    while (alive(id)) {
      if (Date.now() - started > 5_000) break;
      await delay(20);
    }
    expect(alive(id)).toBe(false);
  }, 20_000);

  it('S1 startTurn positive: a pending open then accepts this turn', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    let accepted = 0;
    const turn = await session.startTurn({
      ...prep.turn('prompt', 'turn-a'),
      onInputAccepted: () => {
        accepted += 1;
      },
    });
    expect(accepted).toBe(1);
    expect((await turn.settled).status).toBe('completed');
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
  }, 20_000);

  it('S1 startTurn negative: an open that reports ready is refused before any turn request', async () => {
    const prep = await prepare('open-ready');
    const session = await prep.open();
    await expect(session.startTurn(prep.turn('prompt', 'turn-a'))).rejects.toThrow(
      'Pi host did not report a pending conversation.'
    );
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
    expect(readOps(prep.root).some((op) => op.op === 'open')).toBe(true);
  }, 20_000);

  it('S1 nativeHandle positive: a pending handle proves without a turn', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    expect(readOps(prep.root).map((op) => op.op)).toEqual(['inspect']);
  }, 20_000);

  it('S1 nativeHandle negative: a ready claim that fails the proved handle is unknown', async () => {
    const prep = await prepare('ready-mismatch');
    const session = await prep.open();
    expect((await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled).status).toBe(
      'completed'
    );
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  }, 20_000);

  it('S1 childState positive: running while the host lives and absent after proved exit', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    expect(session.childState()).toBe('running');
    await session.close();
    expect(session.childState()).toBe('absent');
    expect(session.nativeEvidence().processExited).toBe(true);
    expect(session.nativeEvidence().pipesDrained).toBe(true);
  }, 20_000);

  it('S1 childState negative: close in progress is stopping, not absent', async () => {
    const prep = await prepare('hold-close');
    const session = await prep.open();
    const closing = session.close();
    try {
      await waitMark(prep.root, 'close-received');
      expect(session.childState()).toBe('stopping');
      expect(session.childState()).not.toBe('absent');
    } finally {
      await proceed(prep.root);
      await closing;
    }
  }, 20_000);

  it('S1 close positive: close resolves only after the descendant is gone', async () => {
    const prep = await prepare('descendant-close');
    const session = await prep.open();
    let aliveAtResolve = true;
    const closing = session.close().then(async () => {
      const survivor = JSON.parse(await readFile(join(prep.root, 'survivor.json'), 'utf8')) as {
        pid: number;
      };
      aliveAtResolve = alive(survivor.pid);
    });
    await waitMark(prep.root, 'close-acked');
    await proceed(prep.root);
    await closing;
    expect(aliveAtResolve).toBe(false);
    expect(session.childState()).toBe('absent');
  }, 20_000);

  it('S1 close negative: the close receipt leaves close pending while the descendant lives', async () => {
    const prep = await prepare('descendant-close');
    const session = await prep.open();
    let settled = false;
    const closing = session.close().finally(() => {
      settled = true;
    });
    try {
      await waitMark(prep.root, 'close-acked');
      const survivor = JSON.parse(readFileSync(join(prep.root, 'survivor.json'), 'utf8')) as {
        pid: number;
      };
      expect(alive(survivor.pid)).toBe(true);
      expect(settled).toBe(false);
    } finally {
      await proceed(prep.root);
      await closing;
    }
  }, 20_000);

  it('S1 exited positive: a voluntary host exit resolves exited', async () => {
    const prep = await prepare('idle-self-exit');
    const session = await prep.open();
    let rejected = false;
    const ended = session.exited.then(
      () => 'resolved',
      () => {
        rejected = true;
        return 'rejected';
      }
    );
    expect(await ended).toBe('resolved');
    expect(rejected).toBe(false);
    expect(existsSync(join(prep.root, 'voluntary-exit'))).toBe(true);
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
  }, 20_000);

  it('S1 exited negative: close resolves exited and does not reject it', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    let rejected = false;
    const ended = session.exited.then(
      () => 'resolved',
      () => {
        rejected = true;
        return 'rejected';
      }
    );
    await session.close();
    expect(await ended).toBe('resolved');
    expect(rejected).toBe(false);
  }, 20_000);

  it('S1 takeover positive: onInputAccepted runs once for the started reply', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    let accepted = 0;
    const turn = await session.startTurn({
      ...prep.turn('prompt', 'turn-a'),
      onInputAccepted: () => {
        accepted += 1;
      },
    });
    expect(accepted).toBe(1);
    expect((await turn.settled).assistantText).toBe('answer:turn-a');
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
  }, 20_000);

  it('S1 takeover negative: a lost reply is not acceptance and the prompt is not resent', async () => {
    const prep = await prepare('lost-before-ack', { requestTimeoutMs: 1_000 });
    const session = await prep.open();
    let accepted = 0;
    const started = session
      .startTurn({
        ...prep.turn('prompt', 'turn-a'),
        onInputAccepted: () => {
          accepted += 1;
        },
      })
      .then(
        (turn) => turn,
        () => null
      );
    await waitMark(prep.root, 'turn-seen');
    const turn = await started;
    expect(accepted).toBe(0);
    if (turn) {
      expect(await settledStatus(turn.settled)).not.toBe('completed');
    }
    await expect(session.startTurn(prep.turn('prompt', 'turn-a'))).rejects.toThrow(PiAdapterError);
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
  }, 20_000);

  it('S1 same-text positive: the same text on two turns is consumed twice', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('same text', 'turn-a'));
    expect((await first.settled).assistantText).toBe('answer:turn-a');
    const second = await session.startTurn(prep.turn('same text', 'turn-b'));
    expect((await second.settled).assistantText).toBe('answer:turn-b');
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'turn')
        .map((op) => op.prompt)
    ).toEqual(['same text', 'same text']);
  }, 20_000);

  it('S1 same-text negative: a settlement for the first turn does not complete the second', async () => {
    const prep = await prepare('replay-first-id');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('same text', 'turn-a'));
    expect((await first.settled).status).toBe('completed');
    const second = await session.startTurn(prep.turn('same text', 'turn-b'));
    expect(await settledStatus(second.settled)).toBe('pending');
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'settle')
        .every((op) => op.turnId === 'turn-a')
    ).toBe(true);
  }, 20_000);

  it('S1 steer positive: an accepted steer stays on this turn', async () => {
    const prep = await prepare('steer-accept');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const input = 'follow up';
    const steered = await turn.steer?.({
      input,
      inputDigest: digestOf(input),
      inputItemId: 'item-1',
    });
    expect(steered).toEqual({
      disposition: 'accepted',
      inputDigest: digestOf(input),
      inputItemId: 'item-1',
    });
    expect(readOps(prep.root).find((op) => op.op === 'steer')?.turnId).toBe('turn-a');
    expect((await turn.settled).status).toBe('completed');
    expect((await turn.settled).assistantText).toBe('answer:turn-a');
  }, 20_000);

  it('S1 steer negative: a steer reply that names another turn is not accepted', async () => {
    const prep = await prepare('steer-wrong-turn');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const input = 'follow up';
    const steered = await turn.steer?.({
      input,
      inputDigest: digestOf(input),
      inputItemId: 'item-1',
    });
    expect(steered?.disposition).toBe('unknown');
    expect(steered?.disposition).not.toBe('accepted');
  }, 20_000);

  it('S1 steer end positive: a steer after settlement is refused stale', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    expect((await turn.settled).status).toBe('completed');
    const input = 'too late';
    const steered = await turn.steer?.({
      input,
      inputDigest: digestOf(input),
      inputItemId: 'item-1',
    });
    expect(steered).toEqual({ disposition: 'refused', reasonCode: 'stale' });
  }, 20_000);

  it('S1 steer end negative: a steer after settlement is not delivered to the next turn', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('alpha', 'turn-a'));
    await first.settled;
    const input = 'steer-only text';
    await first.steer?.({ input, inputDigest: digestOf(input), inputItemId: 'item-1' });
    await session.startTurn(prep.turn('beta', 'turn-b'));
    const prompts = readOps(prep.root)
      .filter((op) => op.op === 'turn')
      .map((op) => op.prompt);
    expect(prompts).toEqual(['alpha', 'beta']);
    expect(readOps(prep.root).some((op) => op.op === 'steer' || op.input === input)).toBe(false);
  }, 20_000);

  it('S1 completed positive: completed carries this turn text', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('answer:turn-a');
    expect(result.interruptRequested).toBeUndefined();
  }, 20_000);

  it('S1 completed negative: another turn completed frame does not complete this turn', async () => {
    const prep = await prepare('other-turn');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'other-sent');
    expect(await settledStatus(turn.settled)).toBe('pending');
    await proceed(prep.root);
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('answer:turn-a');
    expect(result.assistantText).not.toBe('foreign');
  }, 20_000);

  it('S1 length positive: length is distinct from completed', async () => {
    const prep = await prepare('length');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('length');
    expect(result.stopReason).toBe('pi-length');
    expect(result.assistantText).toBeNull();
    expect(result.status).not.toBe('completed');
  }, 20_000);

  it('S1 length negative: length without pi-length is neither length nor completed', async () => {
    const prep = await prepare('length-malformed');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('length');
    expect(result.status).not.toBe('completed');
    expect(result.assistantText).toBeNull();
  }, 20_000);

  it('S1 failed positive: failed has no assistant candidate', async () => {
    const prep = await prepare('failed');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.stopReason).toBe('pi-prompt-failed');
    expect(result.assistantText).toBeNull();
  }, 20_000);

  it('S1 failed negative: failed that also carries assistant text is not completed', async () => {
    const prep = await prepare('failed-with-text');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.assistantText).toBeNull();
    expect(result.status).not.toBe('completed');
  }, 20_000);

  it('S1 interrupted positive: worker-interrupted freezes interruptRequested', async () => {
    const prep = await prepare('interrupt-proves');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    const result = await turn.settled;
    expect(result.status).toBe('interrupted');
    expect(result.interruptRequested).toBe(true);
    expect(result.assistantText).toBeNull();
    expect(result.status).not.toBe('completed');
  }, 20_000);

  it('S1 interrupted negative: a later interrupted frame does not rewrite completed', async () => {
    const prep = await prepare('freeze-completed');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'settle')
        .map((op) => op.status)
    ).toEqual(['completed', 'interrupted']);
    expect(result.status).toBe('completed');
    expect(result.interruptRequested).toBeUndefined();
  }, 20_000);

  it('S1 duplicate terminal positive: the first completed frame stands', async () => {
    const prep = await prepare('duplicate-keep-first');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'settle')
        .map((op) => op.status)
    ).toEqual(['completed', 'failed']);
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('answer:turn-a');
  }, 20_000);

  it('S1 duplicate terminal negative: a later completed frame does not replace interrupted', async () => {
    const prep = await prepare('duplicate-interrupt-first');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'settle')
        .map((op) => op.status)
    ).toEqual(['interrupted', 'completed']);
    expect(result.status).toBe('interrupted');
    expect(result.interruptRequested).toBe(true);
    expect(result.status).not.toBe('completed');
  }, 20_000);

  it('S1 stale idle positive: a later correlated terminal still completes', async () => {
    const prep = await prepare('noise');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'noise-sent');
    await proceed(prep.root);
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('answer:turn-a');
  }, 20_000);

  it('S1 stale idle negative: idle and optional native frames do not settle the turn', async () => {
    const prep = await prepare('noise');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'noise-sent');
    expect(await settledStatus(turn.settled)).toBe('pending');
    await proceed(prep.root);
  }, 20_000);

  it('S1 cancel race positive: interrupt then worker-interrupted settles interrupted', async () => {
    const prep = await prepare('interrupt-proves');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    const result = await turn.settled;
    expect(result.status).toBe('interrupted');
    expect(result.interruptRequested).toBe(true);
  }, 20_000);

  it('S1 cancel race negative: a completion that correlates first stays completed', async () => {
    const prep = await prepare('completion-wins');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    expect(result.interruptRequested).toBeUndefined();
    expect(result.assistantText).toBe('answer:turn-a');
  }, 20_000);

  it('S1 slot positive: interrupt resolves with the interrupted terminal', async () => {
    const prep = await prepare('interrupt-proves');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    expect((await turn.settled).status).toBe('interrupted');
    await expect(session.startTurn(prep.turn('next', 'turn-b'))).rejects.toThrow(
      /not reusable|already active/
    );
  }, 20_000);

  it('S1 slot negative: the interrupt receipt does not admit the next turn', async () => {
    const prep = await prepare('interrupt-holds');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    let done = false;
    const pending = turn.interrupt().finally(() => {
      done = true;
    });
    try {
      await waitMark(prep.root, 'interrupt-acked');
      expect(done).toBe(false);
      await expect(session.startTurn(prep.turn('next', 'turn-b'))).rejects.toThrow(
        /already active/
      );
      expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
    } finally {
      await proceed(prep.root);
      await pending;
    }
    expect((await turn.settled).status).toBe('interrupted');
  }, 20_000);

  it('S1 disconnect positive: channel end while the process lives fails the turn', async () => {
    const prep = await prepare('disconnect');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(existsSync(join(prep.root, 'process-alive'))).toBe(true);
    expect(existsSync(join(prep.root, 'voluntary-exit'))).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.stopReason).toBe('pi-channel-lost');
  }, 20_000);

  it('S1 disconnect negative: channel loss is not completed and not interrupted', async () => {
    const prep = await prepare('disconnect');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('completed');
    expect(result.status).not.toBe('interrupted');
    expect(result.assistantText).toBeNull();
    expect(result.interruptRequested).toBeUndefined();
  }, 20_000);

  it('S1 process exit positive: a voluntary host exit fails the turn and records process exit', async () => {
    const prep = await prepare('voluntary-exit');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(existsSync(join(prep.root, 'voluntary-exit'))).toBe(true);
    expect(existsSync(join(prep.root, 'process-alive'))).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.nativeEvidence?.processExited).toBe(true);
  }, 20_000);

  it('S1 process exit negative: a voluntary host exit is not interrupted', async () => {
    const prep = await prepare('voluntary-exit');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('interrupted');
    expect(result.status).not.toBe('completed');
    expect(result.interruptRequested).toBeUndefined();
    expect(result.assistantText).toBeNull();
  }, 20_000);

  it('S1 drain positive: close still proves and the host log has no turn', async () => {
    const prep = await prepare('hold-close');
    const session = await prep.open();
    const closing = session.close();
    await waitMark(prep.root, 'close-received');
    await proceed(prep.root);
    await closing;
    expect(session.childState()).toBe('absent');
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
    expect(session.nativeEvidence().pipesDrained).toBe(true);
  }, 20_000);

  it('S1 drain negative: startTurn while close is in progress is refused before a turn request', async () => {
    const prep = await prepare('hold-close');
    const session = await prep.open();
    const closing = session.close();
    try {
      await waitMark(prep.root, 'close-received');
      await expect(session.startTurn(prep.turn('prompt', 'turn-a'))).rejects.toThrow(
        'Pi host is closing.'
      );
      expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
    } finally {
      await proceed(prep.root);
      await closing;
    }
  }, 20_000);

  it('S1 reuse positive: an unproved close rejects', async () => {
    const prep = await prepare('unproved-close');
    const session = await prep.open();
    await expect(session.close()).rejects.toThrow('Pi host close was not proved.');
  }, 20_000);

  it('S1 reuse negative: an unproved close keeps the binding unknown and refuses the next turn', async () => {
    const prep = await prepare('unproved-close');
    const session = await prep.open();
    await expect(session.close()).rejects.toThrow(PiAdapterError);
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    await expect(session.startTurn(prep.turn('prompt', 'turn-a'))).rejects.toThrow(PiAdapterError);
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
  }, 20_000);

  it('S1 late report positive: the new turn keeps its own completed text', async () => {
    const prep = await prepare('late-old');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('old', 'turn-a'));
    expect((await first.settled).assistantText).toBe('answer:turn-a');
    const second = await session.startTurn(prep.turn('new', 'turn-b'));
    expect((await second.settled).assistantText).toBe('answer:turn-b');
    expect((await second.settled).status).toBe('completed');
  }, 20_000);

  it('S1 late report negative: a late failure for the old turn does not rewrite the new turn', async () => {
    const prep = await prepare('late-old');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('old', 'turn-a'));
    await first.settled;
    const second = await session.startTurn(prep.turn('new', 'turn-b'));
    const result = await second.settled;
    expect(
      readOps(prep.root).some(
        (op) => op.op === 'settle' && op.turnId === 'turn-a' && op.status === 'failed'
      )
    ).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.status).not.toBe('failed');
    expect((await first.settled).status).toBe('completed');
  }, 20_000);

  it('S1 pending input positive: the next turn prompt is the text startTurn sent', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    await (await session.startTurn(prep.turn('alpha', 'turn-a'))).settled;
    await (await session.startTurn(prep.turn('beta', 'turn-b'))).settled;
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'turn')
        .map((op) => op.prompt)
    ).toEqual(['alpha', 'beta']);
  }, 20_000);

  it('S1 pending input negative: steer text is not the next turn prompt', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('alpha', 'turn-a'));
    await first.settled;
    const input = 'steer-only text';
    const steered = await first.steer?.({
      input,
      inputDigest: digestOf(input),
      inputItemId: 'item-1',
    });
    expect(steered?.disposition).toBe('refused');
    await session.startTurn(prep.turn('beta', 'turn-b'));
    const prompts = readOps(prep.root)
      .filter((op) => op.op === 'turn')
      .map((op) => op.prompt);
    expect(prompts).toEqual(['alpha', 'beta']);
    expect(prompts).not.toContain(input);
  }, 20_000);

  it('S1 optional signal positive: turn_settled is still required after plan, terminal, and background frames', async () => {
    const prep = await prepare('noise');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'noise-sent');
    expect(await settledStatus(turn.settled)).toBe('pending');
    await proceed(prep.root);
    expect((await turn.settled).status).toBe('completed');
  }, 20_000);

  it('S1 optional signal negative: plan, terminal, and background frames alone do not settle', async () => {
    const prep = await prepare('noise');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'noise-sent');
    expect(await settledStatus(turn.settled)).toBe('pending');
    expect(readOps(prep.root).some((op) => op.op === 'settle')).toBe(false);
    await proceed(prep.root);
  }, 20_000);
});
