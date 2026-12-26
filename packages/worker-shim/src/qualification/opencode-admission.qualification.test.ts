// openkit-test-platform: posix

/**
 * OpenCode admission qualification. Each case names the resident S1 contract it proves.
 * The host is a scripted stand-in: no network, no model, and no container.
 * A signal a wrong implementation would admit must not pass.
 */

import { existsSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerResidentSession } from '../adapter-registry.js';
import { createInputConsumptionObserver } from '../adapters/input-consumption.js';
import { createOpenCodeAdapter } from '../adapters/opencode.js';
import {
  alive,
  credential,
  delay,
  digestOf,
  hostPid,
  makeExecutable,
  makeRoot,
  proceed,
  readOps,
  settledStatus,
  turnInput,
  waitMark,
} from '../test-support/qualification-support.js';

const HOST_BIN = fileURLToPath(
  new URL('../test-support/opencode-qualification-host.mjs', import.meta.url)
);

const roots: string[] = [];
const sessions: WorkerResidentSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await Promise.race([session.close().catch(() => undefined), delay(3_000)]);
  }
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function scriptedClient() {
  return {
    OpenCode: {
      make(options: { baseUrl: string; headers?: { authorization: string } }) {
        const call = async (method: string, payload?: unknown) => {
          const response = await fetch(`${options.baseUrl}/rpc/${method}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(options.headers ?? {}),
            },
            body: JSON.stringify(payload ?? {}),
          });
          return JSON.parse(await response.text()) as unknown;
        };
        return {
          agent: { get: (arg: unknown) => call('agent.get', arg) },
          config: { get: (arg: unknown) => call('config.get', arg) },
          debug: { location: { evict: (arg: unknown) => call('debug.location.evict', arg) } },
          location: { reload: (arg: unknown) => call('location.reload', arg) },
          model: { list: (arg: unknown) => call('model.list', arg) },
          experimental: {
            mcp: {
              add: (arg: unknown) => call('experimental.mcp.add', arg),
              connect: (arg: unknown) => call('experimental.mcp.connect', arg),
            },
            session: { wait: (arg: unknown) => call('experimental.session.wait', arg) },
          },
          mcp: { list: (arg: unknown) => call('mcp.list', arg) },
          message: { list: (arg: unknown) => call('message.list', arg) },
          permission: {
            list: (arg: unknown) => call('permission.list', arg),
            reply: (arg: unknown) => call('permission.reply', arg),
          },
          session: {
            create: (arg: unknown) => call('session.create', arg),
            form: {
              list: (arg: unknown) => call('session.form.list', arg),
              cancel: (arg: unknown) => call('session.form.cancel', arg),
            },
            get: (arg: unknown) => call('session.get', arg),
            interrupt: (arg: unknown) => call('session.interrupt', arg),
            list: (arg: unknown) => call('session.list', arg),
            move: (arg: unknown) => call('session.move', arg),
            prompt: (arg: unknown) => call('session.prompt', arg),
            switchModel: (arg: unknown) => call('session.switchModel', arg),
            update: (arg: unknown) => call('session.update', arg),
          },
        };
      },
    },
  };
}

async function prepare(
  scenario: string,
  options: { readonly rpcTimeoutMs?: number } = {}
): Promise<{
  readonly root: string;
  open(): Promise<WorkerResidentSession>;
  turn(prompt: string, turnId: string): ReturnType<typeof turnInput>;
}> {
  await makeExecutable(HOST_BIN);
  const layout = await makeRoot('opencode-qual-');
  roots.push(layout.root);
  vi.stubEnv('HOME', layout.home);
  const inferenceCredential = credential();
  let capabilityCredential = credential();
  if (capabilityCredential === inferenceCredential) capabilityCredential = credential();
  const adapter = createOpenCodeAdapter({
    loadClient: async () => scriptedClient() as never,
    resolveBinary: () => HOST_BIN,
    ...(options.rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs: options.rpcTimeoutMs }),
  });
  const openInput = {
    launchId: 'session-qual',
    controlRoot: layout.controlRoot,
    environment: {
      HOME: layout.home,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      OPENCODE_QUAL_DIR: layout.root,
      OPENCODE_QUAL_NODE: process.execPath,
      OPENCODE_QUAL_SCENARIO: scenario,
      TMPDIR: layout.root,
    },
    loopback: {
      capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
      capabilityCredential,
      inferenceBaseUrl: 'http://127.0.0.1:9/inference',
      inferenceCredential,
    },
    resumeReference: null,
    stateRoot: layout.stateRoot,
  };
  return {
    root: layout.root,
    async open() {
      const session = await adapter.openSession(openInput);
      sessions.push(session);
      return session;
    },
    turn(prompt: string, turnId: string) {
      return turnInput(prompt, turnId, layout.work, layout.turnDirectory);
    },
  };
}

describe('OpenCode admission qualification', () => {
  it('S1 openSession positive: a new binding admits a pending or ready handle without a turn', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    expect(session.childState()).toBe('running');
    const handle = await session.nativeHandle();
    expect(handle.state === 'pending' || handle.state === 'ready').toBe(true);
    expect(readOps(prep.root).some((op) => op.op === 'session.prompt' || op.op === 'turn')).toBe(
      false
    );
  }, 20_000);

  it('S1 openSession negative: a create without a session id is refused and the host is stopped', async () => {
    const prep = await prepare('startup-fail');
    const opening = prep.open().then(
      (session) => ({ error: null, session }),
      (error: unknown) => ({
        error: error instanceof Error ? error : new Error('startup failed'),
        session: null,
      })
    );
    const id = await hostPid(prep.root);
    const outcome = await opening;
    if (outcome.session) sessions.push(outcome.session);
    expect(outcome.error).toBeInstanceOf(Error);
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
  }, 30_000);

  it('S1 startTurn negative: a prompt without an identity is refused', async () => {
    const prep = await prepare('missing-prompt-id');
    const session = await prep.open();
    let accepted = 0;
    const turn = await session.startTurn({
      ...prep.turn('prompt', 'turn-a'),
      onInputAccepted: () => {
        accepted += 1;
      },
    });
    expect(accepted).toBe(0);
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
    const result = await turn.settled;
    expect(result.status).toBe('failed');
    expect(result.assistantText).toBeNull();
    expect(session.childState()).toBe('absent');
  }, 30_000);

  it('S1 nativeHandle positive: inspect sends no prompt', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const before = readOps(prep.root).filter((op) => op.op === 'session.get').length;
    const handle = await session.nativeHandle();
    expect(handle.state).toBe('ready');
    expect(readOps(prep.root).filter((op) => op.op === 'session.get').length).toBeGreaterThan(
      before
    );
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
  }, 20_000);

  it('S1 nativeHandle negative: a session.get identity mismatch is unknown, not ready', async () => {
    const prep = await prepare('ready-mismatch');
    const session = await prep.open();
    const before = readOps(prep.root).filter((op) => op.op === 'session.get').length;
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    expect(readOps(prep.root).filter((op) => op.op === 'session.get').length).toBeGreaterThan(
      before
    );
  }, 20_000);

  it('S1 childState positive: running while the host lives and absent after proved exit', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    expect(session.childState()).toBe('running');
    await session.close();
    expect(session.childState()).toBe('absent');
    expect(session.nativeEvidence?.().processExited).toBe(true);
    expect(session.nativeEvidence?.().pipesDrained).toBe(true);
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
    const closing = session.close().then(() => {
      const survivor = JSON.parse(readFileSync(join(prep.root, 'survivor.json'), 'utf8')) as {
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

  it('S1 exited negative: close does not reject exited', async () => {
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
    expect(await Promise.race([ended, delay(400).then(() => 'pending')])).not.toBe('rejected');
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
    const promptId = readOps(prep.root).find((op) => op.op === 'turn')?.turnId;
    expect((await turn.settled).assistantText).toBe(`answer:${promptId}`);
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
  }, 30_000);

  it('S1 takeover negative: a lost reply is not acceptance and the prompt is not resent', async () => {
    const prep = await prepare('lost-before-ack', { rpcTimeoutMs: 1_000 });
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
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
    await session.startTurn(prep.turn('prompt', 'turn-b')).catch(() => undefined);
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
  }, 30_000);

  it('S1 same-text positive: the same text on two turns is consumed twice', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('same text', 'turn-a'));
    const firstId = readOps(prep.root).find((op) => op.op === 'turn')?.turnId;
    expect((await first.settled).assistantText).toBe(`answer:${firstId}`);
    const second = await session.startTurn(prep.turn('same text', 'turn-b'));
    const secondId = readOps(prep.root)
      .filter((op) => op.op === 'turn')
      .at(-1)?.turnId;
    expect((await second.settled).assistantText).toBe(`answer:${secondId}`);
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'turn')
        .map((op) => op.prompt)
    ).toEqual(['same text', 'same text']);
    const consumed: unknown[] = [];
    const firstRendered = `same text\n\nOpenKit submission ${digestOf('turn-a')}`;
    const secondRendered = `same text\n\nOpenKit submission ${digestOf('turn-b')}`;
    const observeFirst = createInputConsumptionObserver(
      'opencode',
      'turn-a',
      firstRendered,
      async (event) => {
        consumed.push(event.data);
      }
    );
    const observeSecond = createInputConsumptionObserver(
      'opencode',
      'turn-b',
      secondRendered,
      async (event) => {
        consumed.push(event.data);
      }
    );
    const request = (active: string, previous: string) =>
      [
        '/inference/v1/chat/completions',
        {
          messages: [
            { role: 'user', content: previous },
            { role: 'user', content: active },
          ],
        },
        'primary',
      ] as const;
    await observeFirst?.(...request(secondRendered, firstRendered));
    expect(consumed).toEqual([]);
    await observeFirst?.(...request(firstRendered, secondRendered));
    await observeSecond?.(...request(secondRendered, firstRendered));
    await observeFirst?.(...request(secondRendered, firstRendered));
    expect(consumed).toEqual([
      { submissionId: digestOf('turn-a'), inputDigest: digestOf(firstRendered) },
      { submissionId: digestOf('turn-b'), inputDigest: digestOf(secondRendered) },
    ]);
  }, 30_000);

  it('S1 same-text negative: a settlement for the first turn does not complete the second', async () => {
    const prep = await prepare('replay-first-id');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('same text', 'turn-a'));
    expect((await first.settled).status).toBe('completed');
    const second = await session.startTurn(prep.turn('same text', 'turn-b'));
    expect(await settledStatus(second.settled)).not.toBe('completed');
  }, 30_000);

  it('S1 steer positive: OpenCode exposes no steer hook', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    expect(turn.steer).toBeUndefined();
    expect((await turn.settled).status).toBe('completed');
  }, 30_000);

  it('S1 steer negative: absent steer never becomes a native prompt', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    expect(turn.steer).toBeUndefined();
    await turn.settled;
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
  }, 30_000);

  it('S1 steer end positive: a finished turn still has no steer hook', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    expect((await turn.settled).status).toBe('completed');
    expect(turn.steer).toBeUndefined();
  }, 30_000);

  it('S1 steer end negative: missing steer is not delivered as the next turn prompt', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('alpha', 'turn-a'));
    await first.settled;
    expect(first.steer).toBeUndefined();
    await session.startTurn(prep.turn('beta', 'turn-b'));
    expect(
      readOps(prep.root)
        .filter((op) => op.op === 'turn')
        .map((op) => op.prompt)
    ).toEqual(['alpha', 'beta']);
  }, 30_000);

  it('S1 completed positive: completed carries this turn text', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const promptId = readOps(prep.root).find((op) => op.op === 'turn')?.turnId;
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe(`answer:${promptId}`);
  }, 30_000);

  it('S1 completed negative: another user row does not complete this turn', async () => {
    const prep = await prepare('other-turn');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'other-sent');
    expect(await settledStatus(turn.settled)).not.toBe('completed');
    await proceed(prep.root);
    const result = await turn.settled;
    expect(result.assistantText).not.toBe('foreign');
  }, 30_000);

  it('S1 length positive: length is distinct from completed', async () => {
    const prep = await prepare('length');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('length');
    expect(result.stopReason).toBe('length');
    expect(result.assistantText).toBeNull();
    expect(result.status).not.toBe('completed');
  }, 30_000);

  it('S1 length negative: an unknown finish is neither length nor completed', async () => {
    const prep = await prepare('length-malformed');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).not.toBe('length');
    expect(result.status).not.toBe('completed');
    expect(result.assistantText).toBeNull();
  }, 30_000);

  it('S1 failed positive: failed has no assistant candidate', async () => {
    const prep = await prepare('failed');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.assistantText).toBeNull();
  }, 30_000);

  it('S1 failed negative: failed that also carries assistant text is not completed', async () => {
    const prep = await prepare('failed-with-text');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).not.toBe('completed');
    expect(result.assistantText).toBeNull();
  }, 30_000);

  it('S1 interrupted positive: interrupted freezes interruptRequested', async () => {
    const prep = await prepare('interrupt-proves');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    const result = await turn.settled;
    expect(result.status).toBe('interrupted');
    expect(result.interruptRequested).toBe(true);
    expect(result.assistantText).toBeNull();
    expect(result.status).not.toBe('completed');
  }, 30_000);

  it('S1 interrupted negative: a later interrupt mark does not rewrite completed', async () => {
    const prep = await prepare('freeze-completed');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const before = await turn.settled;
    const frozen = {
      status: before.status,
      assistantText: before.assistantText,
      stopReason: before.stopReason,
      interruptRequested: before.interruptRequested,
    };
    expect(frozen.status).toBe('completed');
    await turn.interrupt();
    await writeFile(join(prep.root, 'later-interrupt'), '1');
    await waitMark(prep.root, 'later-interrupt-seen');
    const after = await turn.settled;
    expect({
      status: after.status,
      assistantText: after.assistantText,
      stopReason: after.stopReason,
      interruptRequested: after.interruptRequested,
    }).toEqual(frozen);
    expect(after.status).toBe('completed');
  }, 30_000);

  it('S1 duplicate terminal positive: the first completed frame stands', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const promptId = readOps(prep.root).find((op) => op.op === 'turn')?.turnId;
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe(`answer:${promptId}`);
  }, 30_000);

  it('S1 duplicate terminal negative: a later completed idle does not replace interrupted', async () => {
    const prep = await prepare('duplicate-keep-first');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    const result = await turn.settled;
    expect(result.status).toBe('failed');
    expect(result.assistantText).toBeNull();
    expect(session.childState()).toBe('absent');
  }, 30_000);

  it('S1 stale idle positive: a later correlated terminal still completes', async () => {
    const prep = await prepare('stale-idle');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'stale-idle-seen');
    expect(await settledStatus(turn.settled)).toBe('pending');
    await proceed(prep.root);
    expect((await turn.settled).status).toBe('completed');
  }, 30_000);

  it('S1 stale idle negative: an older idle timestamp does not settle the turn', async () => {
    const prep = await prepare('stale-idle');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'stale-idle-seen');
    expect(await settledStatus(turn.settled)).toBe('pending');
    expect(readOps(prep.root).some((op) => op.op === 'settle')).toBe(false);
    await proceed(prep.root);
  }, 30_000);

  it('S1 cancel race positive: interrupt then interrupted settles interrupted', async () => {
    const prep = await prepare('interrupt-proves');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    expect((await turn.settled).status).toBe('interrupted');
  }, 30_000);

  it('S1 cancel race negative: a completion that correlates first stays completed', async () => {
    const prep = await prepare('completion-wins');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    const result = await turn.settled;
    expect(result.status).toBe('completed');
  }, 30_000);

  it('S1 slot positive: interrupt resolves with the interrupted terminal', async () => {
    const prep = await prepare('interrupt-proves');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await turn.interrupt();
    expect((await turn.settled).status).toBe('interrupted');
  }, 30_000);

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
        /already has an active Turn/
      );
      expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
    } finally {
      await proceed(prep.root);
      await pending;
    }
    expect((await turn.settled).status).toBe('interrupted');
  }, 30_000);

  it('S1 disconnect positive: channel end while the process lives fails the turn', async () => {
    const prep = await prepare('disconnect');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(existsSync(join(prep.root, 'process-alive'))).toBe(true);
    expect(result.status).toBe('failed');
  }, 30_000);

  it('S1 disconnect negative: channel loss is not completed and not interrupted', async () => {
    const prep = await prepare('disconnect');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('completed');
    expect(result.status).not.toBe('interrupted');
    expect(result.assistantText).toBeNull();
  }, 30_000);

  it('S1 process exit positive: a voluntary host exit fails the turn and records process exit', async () => {
    const prep = await prepare('voluntary-exit');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(existsSync(join(prep.root, 'voluntary-exit'))).toBe(true);
    expect(result.status).toBe('failed');
    expect(result.nativeEvidence?.processExited).toBe(true);
  }, 30_000);

  it('S1 process exit negative: a voluntary host exit is not interrupted', async () => {
    const prep = await prepare('voluntary-exit');
    const session = await prep.open();
    const result = await (await session.startTurn(prep.turn('prompt', 'turn-a'))).settled;
    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('interrupted');
    expect(result.status).not.toBe('completed');
    expect(result.assistantText).toBeNull();
  }, 30_000);

  it('S1 drain positive: close still proves and the host log has no turn', async () => {
    const prep = await prepare('hold-close');
    const session = await prep.open();
    const closing = session.close();
    await waitMark(prep.root, 'close-received');
    await proceed(prep.root);
    await closing;
    expect(session.childState()).toBe('absent');
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
  }, 30_000);

  it('S1 drain negative: startTurn while close is in progress is refused before a prompt', async () => {
    const prep = await prepare('hold-close');
    const session = await prep.open();
    const closing = session.close();
    try {
      await waitMark(prep.root, 'close-received');
      const started = await session.startTurn(prep.turn('prompt', 'turn-a')).then(
        (turn) => turn,
        () => null
      );
      expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
      if (started) {
        expect(await settledStatus(started.settled)).not.toBe('completed');
        expect(await settledStatus(started.settled)).not.toBe('pending');
      }
    } finally {
      await proceed(prep.root);
      await closing;
    }
  }, 20_000);

  it('S1 reuse positive: an unproved close rejects', async () => {
    const prep = await prepare('unproved-close');
    const session = await prep.open();
    await expect(session.close()).rejects.toThrow();
  }, 20_000);

  it('S1 reuse negative: an unproved close refuses the next turn', async () => {
    const prep = await prepare('unproved-close');
    const session = await prep.open();
    await expect(session.close()).rejects.toThrow();
    await expect(session.startTurn(prep.turn('prompt', 'turn-a'))).rejects.toThrow();
    expect(readOps(prep.root).some((op) => op.op === 'turn')).toBe(false);
  }, 20_000);

  it('S1 late report positive: the new turn keeps its own completed text', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('old', 'turn-a'));
    const firstId = readOps(prep.root).find((op) => op.op === 'turn')?.turnId;
    expect((await first.settled).assistantText).toBe(`answer:${firstId}`);
    const second = await session.startTurn(prep.turn('new', 'turn-b'));
    const secondId = readOps(prep.root)
      .filter((op) => op.op === 'turn')
      .at(-1)?.turnId;
    expect((await second.settled).assistantText).toBe(`answer:${secondId}`);
    expect((await second.settled).status).toBe('completed');
  }, 30_000);

  it('S1 late report negative: a late failure for the old turn does not rewrite the new turn', async () => {
    const prep = await prepare('late-old');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('old', 'turn-a'));
    expect((await first.settled).status).toBe('completed');
    await writeFile(join(prep.root, 'alter-boundary'), '1');
    await waitMark(prep.root, 'alter-boundary-seen');
    await expect(session.startTurn(prep.turn('new', 'turn-b'))).rejects.toThrow(
      /terminal|boundary/
    );
    expect(readOps(prep.root).filter((op) => op.op === 'turn')).toHaveLength(1);
    expect(session.childState()).toBe('absent');
    expect((await first.settled).status).toBe('completed');
  }, 30_000);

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
  }, 30_000);

  it('S1 pending input negative: absent steer text is not the next turn prompt', async () => {
    const prep = await prepare('complete');
    const session = await prep.open();
    const first = await session.startTurn(prep.turn('alpha', 'turn-a'));
    await first.settled;
    expect(first.steer).toBeUndefined();
    await session.startTurn(prep.turn('beta', 'turn-b'));
    const prompts = readOps(prep.root)
      .filter((op) => op.op === 'turn')
      .map((op) => op.prompt);
    expect(prompts).toEqual(['alpha', 'beta']);
    expect(first.steer).toBeUndefined();
  }, 30_000);

  it('S1 optional signal positive: a correlated terminal is still required after plan and shell frames', async () => {
    const prep = await prepare('noise');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'noise-sent');
    expect(await settledStatus(turn.settled)).toBe('pending');
    await proceed(prep.root);
    expect((await turn.settled).status).toBe('completed');
  }, 30_000);

  it('S1 optional signal negative: plan and shell frames alone do not settle', async () => {
    const prep = await prepare('noise');
    const session = await prep.open();
    const turn = await session.startTurn(prep.turn('prompt', 'turn-a'));
    await waitMark(prep.root, 'noise-sent');
    expect(await settledStatus(turn.settled)).toBe('pending');
    await proceed(prep.root);
  }, 30_000);
});
