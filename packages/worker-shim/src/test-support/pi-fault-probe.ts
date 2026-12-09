/** Isolated scripted-peer fault probe for the Pi resident adapter. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { removePrivateTree } from '@openkit/storage';
import type { WorkerResidentSession, WorkerResidentTurnInput } from '../adapter-registry.js';
import { createPiResidentAdapter } from '../adapters/pi.js';
import { LifecycleDeadline } from '../lifecycle-deadline.js';
import { cleanupOwnedDirectory, createOwnedDirectory } from '../process-supervisor.js';
import { probeDeadline } from './fault-probe-runner.js';
import { waitForPiHostReadiness } from './pi-host-readiness.js';

const scenario = process.argv[1] ?? '';
const ownedRoot = await createOwnedDirectory({ prefix: 'pi-fault-' });
const root = ownedRoot.path;
for (const name of ['state', 'control', 'work', 'home']) mkdirSync(join(root, name));
const pidFileName = 'peer.json';
const pidFile = join(root, pidFileName);

const peerPath = join(root, 'peer.mjs');
writeFileSync(
  peerPath,
  `
import { readFileSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';

const mode = process.env.PI_FAULT_SCENARIO ?? '';
const pidFile = process.env.PI_FAULT_PID_FILE ?? '';
if (pidFile) {
  const stat = readFileSync('/proc/' + process.pid + '/stat', 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/u);
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));
}

const channel = new Socket({ fd: 3, readable: true, writable: true });
let opened = false;
let activeTurnId = '';
let buffer = '';

const send = (value) => channel.write(JSON.stringify(value) + '\\n');

process.on('SIGUSR2', () => {
  if (mode === 'drop') {
    channel.end();
  } else if (mode === 'malformed-frame') {
    channel.write('{bad json\\n');
  } else if (mode === 'malformed-terminal') {
    send({
      event: 'turn_settled',
      turnId: activeTurnId,
      outcome: { status: 'future-status' },
      nativeHandle: { state: 'pending' },
      compactionEntryIds: [],
    });
  } else if (mode === 'premature-close') {
    process.exit(0);
  }
});

channel.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const nl = buffer.indexOf('\\n');
    if (nl < 0) break;
    const request = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (request.id === 0 && request.op === undefined) {
      send({
        id: 0,
        ok: false,
        error: { code: 'invalid_request', message: 'Request is invalid.' },
      });
    } else if (request.op === 'inspect' && !opened) {
      send({
        id: request.id,
        ok: false,
        error: { code: 'invalid_state', message: 'Host is not open.' },
      });
    } else if (request.op === 'open') {
      opened = true;
      send({ id: request.id, ok: true, result: { nativeHandle: { state: 'pending' } } });
    } else if (request.op === 'turn') {
      activeTurnId = request.turnId;
      send({ id: request.id, ok: true, result: { state: 'started' } });
    } else if (request.op === 'interrupt') {
      // Deliberately withhold interrupt reply for barrier-timeout / unproved-stop.
    } else if (request.op === 'close') {
      send({
        id: request.id,
        ok: true,
        result: { state: 'closed', nativeHandle: { state: 'pending' } },
      });
      process.exit(0);
    }
  }
});
setInterval(() => {}, 1_000);
`
);

const cred = (seed: string) => createHash('sha256').update(seed).digest('base64url');
let session: WorkerResidentSession | undefined;
let observedChannel: Duplex | undefined;
let postCleanupPath = root;
let probeCleanupDone = false;

async function reapVerifiedPeer(filePath: string): Promise<boolean> {
  if (!existsSync(filePath)) return true;
  const { pid, startTimeTicks } = JSON.parse(readFileSync(filePath, 'utf8')) as {
    pid: number;
    startTimeTicks: string;
  };
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/u);
    if (fields[19] === startTimeTicks) {
      process.kill(pid, 'SIGKILL');
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return true;
  }
  for (let i = 0; i < 80; i++) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat
        .slice(stat.lastIndexOf(')') + 2)
        .trim()
        .split(/\s+/u);
      if (fields[19] !== startTimeTicks || fields[0] === 'Z') return true;
    } catch {
      return true;
    }
    await delay(25);
  }
  return false;
}

try {
  let readiness: Promise<void> | undefined;
  const adapter = createPiResidentAdapter({
    hostCommand: [process.execPath, peerPath],
    requestTimeoutMs: 250,
    closeExitTimeoutMs: 150,
    observeChannel: (channel) => {
      observedChannel = channel;
      readiness = waitForPiHostReadiness(channel);
    },
  });

  session = await adapter.openSession({
    agentSessionId: 'as_00000000-0000-730e-88b8-d76794f39a2f',
    controlRoot: join(root, 'control'),
    stateRoot: join(root, 'state'),
    environment: {
      PATH: process.env.PATH ?? '',
      HOME: join(root, 'home'),
      TMPDIR: tmpdir(),
      PI_FAULT_SCENARIO: scenario,
      PI_FAULT_PID_FILE: pidFile,
    },
    resumeReference: null,
    loopback: {
      inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
      inferenceCredential: cred('pi-fault-inference'),
      capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
      capabilityCredential: cred('pi-fault-capability'),
    },
  });
  await readiness;

  const route: WorkerResidentTurnInput['llmRoute'] = {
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
  const input: WorkerResidentTurnInput = {
    llmRoute: route,
    allowedLlmRoutes: [route],
    mcpServerIds: [],
    skillTargetPaths: [],
    workingDirectory: join(root, 'work'),
    turnDirectory: join(root, 'work'),
    turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
    turnInput: 'probe',
    runtimeCapture: {
      captureCoverage: { scope: 'workspace', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'snapshot',
    },
  };

  const active = await session.startTurn(input);
  const { pid: peerPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
    pid: number;
    startTimeTicks: string;
  };
  assert.ok(peerPid > 0, 'scripted Pi peer PID must be recorded');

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

  if (
    scenario === 'drop' ||
    scenario === 'malformed-frame' ||
    scenario === 'malformed-terminal' ||
    scenario === 'premature-close'
  ) {
    process.kill(peerPid, 'SIGUSR2');
  } else if (scenario === 'drop-error') {
    assert.ok(observedChannel, 'private channel must be observed');
    observedChannel.destroy(new Error('injected fd3 error'));
  } else if (scenario === 'barrier-timeout') {
    await active.interrupt(new LifecycleDeadline(350, 200));
  } else if (scenario === 'unproved-stop') {
    // Exhausted cleanup tail proves Pi refuses to claim absence when stop cannot be confirmed.
    await assert.rejects(active.interrupt(new LifecycleDeadline(120, 0)));
  } else {
    throw new Error(`Unknown Pi fault scenario: ${scenario}`);
  }

  const settled = await probeDeadline(observed, 5_000, 'timed-out' as const);
  assert.notEqual(settled, 'timed-out', 'fault settlement must complete within bound');

  if (scenario === 'unproved-stop') {
    assert.equal(outcome, 'rejected', 'unproved stop must reject Turn settlement');
    assert.notEqual(session.childState(), 'absent', 'unproved stop must not report absent');
    assert.equal((await session.nativeHandle()).state, 'unknown');
    await assert.rejects(session.startTurn(input), 'binding must refuse reuse after unproved stop');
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

  console.log('PROBE-PASS scripted-peer pi', scenario);
} finally {
  await session?.close().catch(() => undefined);
  const unproved = scenario === 'unproved-stop';
  const stopProved = !unproved && session?.childState() === 'absent';
  if (!probeCleanupDone) {
    const dirResult = await cleanupOwnedDirectory(ownedRoot, { stopProved });
    postCleanupPath = dirResult.path;
  }
  const reaped = await reapVerifiedPeer(join(postCleanupPath, pidFileName));
  if (unproved && reaped && existsSync(postCleanupPath)) {
    await removePrivateTree(postCleanupPath);
  }
}
