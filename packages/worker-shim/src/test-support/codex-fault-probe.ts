/** Isolated scripted-peer fault probe for the Codex resident adapter. */
import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removePrivateTree } from '@openkit/storage';
import type { WorkerResidentSession, WorkerResidentTurnInput } from '../adapter-registry.js';
import { openCodexResidentSession } from '../adapters/codex.js';
import { LifecycleDeadline } from '../lifecycle-deadline.js';
import { cleanupOwnedDirectory, createOwnedDirectory } from '../process-supervisor.js';
import { probeDeadline } from './fault-probe-runner.js';

const scenario = process.argv[1] ?? '';
const ownedRoot = await createOwnedDirectory({ prefix: 'codex-fault-' });
const root = ownedRoot.path;
for (const name of ['state', 'control', 'work', 'home']) mkdirSync(join(root, name));

const peerPath = join(root, 'peer.mjs');
writeFileSync(
  peerPath,
  `
const mode = process.env.CODEX_FAULT_SCENARIO ?? '';
const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
let activeTurnId = 'turn-1';
let buffer = '';

process.on('SIGUSR2', () => {
  if (mode === 'malformed-frame' || mode === 'unproved-stop-on-fault') {
    process.stdout.write('{malformed-json\\n');
  } else if (mode === 'malformed-terminal') {
    send({
      method: 'turn/completed',
      params: {
        threadId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        turnId: activeTurnId,
        turn: { id: activeTurnId, status: 'future-unknown', items: [] },
      },
    });
  } else if (mode === 'premature-close') {
    process.exit(0);
  }
});

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf('\\n');
    if (nl < 0) break;
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id == null || typeof msg.method !== 'string') continue;
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'config/read') {
      send({ id: msg.id, result: { config: { mcp_servers: {} } } });
    } else if (msg.method === 'thread/start') {
      send({ id: msg.id, result: { thread: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } } });
    } else if (msg.method === 'skills/extraRoots/set') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: activeTurnId, status: 'inProgress', items: [] } } });
    } else if (msg.method === 'turn/interrupt') {
      // Deliberately withhold reply and terminal for barrier-timeout / unproved-stop.
    }
  }
});
setInterval(() => {}, 1_000);
`
);

let session: WorkerResidentSession | undefined;
let child: ChildProcessWithoutNullStreams | undefined;
const unproved = scenario === 'unproved-stop' || scenario === 'unproved-stop-on-fault';
let postCleanupPath = root;
let probeCleanupDone = false;

try {
  session = await openCodexResidentSession(
    {
      agentSessionId: 'as_00000000-0000-7d2a-839d-e6c0a55127b5',
      controlRoot: join(root, 'control'),
      stateRoot: join(root, 'state'),
      environment: {
        PATH: process.env.PATH ?? '',
        HOME: join(root, 'home'),
        TMPDIR: tmpdir(),
        CODEX_FAULT_SCENARIO: scenario,
      },
      resumeReference: null,
      loopback: {
        inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
        inferenceCredential: 'synthetic-codex-inference-credential',
        capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
        capabilityCredential: 'synthetic-codex-capability-credential',
      },
    },
    {
      controlTimeoutMs: 250,
      stopGraceMs: 120,
      spawnProcess: (_binary, _args, options) => {
        const spawned = spawn(process.execPath, [peerPath], {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child = spawned;
        return spawned;
      },
    }
  );

  const route: WorkerResidentTurnInput['llmRoute'] = {
    credentialVisibility: 'placeholder',
    endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
    id: 'route-1',
    model: 'probe-model',
    providerInstanceId: 'provider-1',
  };
  const input: WorkerResidentTurnInput = {
    llmRoute: route,
    allowedLlmRoutes: [route],
    mcpServerIds: [],
    skillTargetPaths: [],
    workingDirectory: join(root, 'work'),
    turnDirectory: join(root, 'work'),
    turnId: 'tu_00000000-0000-7d2a-839d-e6c0a55127b5',
    turnInput: 'probe',
    runtimeCapture: {
      captureCoverage: { scope: 'workspace', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'snapshot',
    },
  };

  const active = await session.startTurn(input);
  assert.ok(child && typeof child.pid === 'number', 'scripted Codex peer must be spawned');

  let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  const observed = active.settled.then(
    (result) => {
      outcome = 'fulfilled';
      return result;
    },
    () => {
      outcome = 'rejected';
      return null;
    }
  );

  if (unproved) {
    child.kill = (() => true) as ChildProcessWithoutNullStreams['kill'];
  }

  if (scenario === 'drop') {
    child.stdout.destroy(new Error('injected stdout drop'));
  } else if (scenario === 'drop-write') {
    child.stdin.emit('error', Object.assign(new Error('injected EPIPE'), { code: 'EPIPE' }));
  } else if (
    scenario === 'malformed-frame' ||
    scenario === 'malformed-terminal' ||
    scenario === 'premature-close' ||
    scenario === 'unproved-stop-on-fault'
  ) {
    process.kill(child.pid, 'SIGUSR2');
  } else if (scenario === 'barrier-timeout') {
    await active.interrupt(new LifecycleDeadline(350, 200));
  } else if (scenario === 'unproved-stop') {
    await assert.rejects(active.interrupt(new LifecycleDeadline(300, 180)));
  } else {
    throw new Error(`Unknown Codex fault scenario: ${scenario}`);
  }

  const settled = await probeDeadline(observed, 5_000, 'timed-out' as const);
  assert.notEqual(settled, 'timed-out', 'fault settlement must complete within bound');

  if (unproved) {
    assert.equal(outcome, 'rejected', 'unproved stop must reject Turn settlement');
    assert.notEqual(session.childState(), 'absent', 'unproved stop must not report absent');
    assert.equal((await session.nativeHandle()).state, 'unknown');
    await assert.rejects(session.close(), 'close must reject while process exit is unproved');
    const fencedStart = await session.startTurn(input).then(
      (turn) => ({ kind: 'turn' as const, turn }),
      () => ({ kind: 'rejected' as const })
    );
    if (fencedStart.kind === 'turn') {
      await assert.rejects(fencedStart.turn.settled, 'fenced Turn settlement must reject');
    }
    const dirResult = await cleanupOwnedDirectory(ownedRoot, { stopProved: false });
    probeCleanupDone = true;
    postCleanupPath = dirResult.path;
    assert.equal(dirResult.cleaned, false);
  } else {
    assert.equal(outcome, 'fulfilled', 'proved fault stop must settle failed result');
    assert.equal(typeof settled === 'object' && settled?.status, 'failed');
    assert.equal(typeof settled === 'object' && settled?.assistantText, null);
    assert.equal(session.childState(), 'absent');
    assert.equal((await session.nativeHandle()).state, 'unknown');
    await assert.rejects(session.startTurn(input), 'binding must refuse reuse after fault');
  }

  console.log('PROBE-PASS scripted-peer codex', scenario);
} finally {
  if (child && Object.hasOwn(child, 'kill')) {
    Reflect.deleteProperty(child, 'kill');
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await probeDeadline(exited, 2_000, undefined);
  }
  await session?.close().catch(() => undefined);
  const stopProved = !unproved && (!child || child.exitCode !== null || child.signalCode !== null);
  if (!probeCleanupDone) {
    const dirResult = await cleanupOwnedDirectory(ownedRoot, { stopProved });
    postCleanupPath = dirResult.path;
  }
  if (
    unproved &&
    (!child || child.exitCode !== null || child.signalCode !== null) &&
    existsSync(postCleanupPath)
  ) {
    await removePrivateTree(postCleanupPath);
  }
}
