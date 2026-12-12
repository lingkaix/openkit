import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';

/**
 * Scripted Pi host for admission qualification. It speaks the private fd 3
 * channel and never contacts a model or a network. PI_QUAL_SCENARIO selects
 * the fault. Requests are logged as soon as they arrive, before any wait.
 */

const scenario = process.env.PI_QUAL_SCENARIO ?? 'complete';
const dir = process.env.PI_QUAL_DIR ?? '';
const nodeBin = process.env.PI_QUAL_NODE || process.execPath;
const channel = new Socket({ fd: 3, readable: true, writable: true });
channel.on('error', () => undefined);
setInterval(() => undefined, 1_000);

const pending = [];
let buffer = '';
let draining = false;
let opened = null;
let handle = null;
let persisted = false;
let firstTurnId = null;

writeFileSync(join(dir, 'host.pid'), `${process.pid}\n`);

function log(entry) {
  appendFileSync(join(dir, 'ops.jsonl'), `${JSON.stringify(entry)}\n`);
}

function mark(name) {
  writeFileSync(join(dir, name), '1');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFile(name) {
  const path = join(dir, name);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (existsSync(path)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 15_000) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${name}`));
      }
    }, 15);
  });
}

function send(value) {
  channel.write(`${JSON.stringify(value)}\n`);
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fail(id, code, message) {
  send({ id, ok: false, error: { code, message } });
}

function pendingHandle() {
  return { state: 'pending' };
}

function readyHandle() {
  return { state: 'ready', handle: handle.text, digest: digest(handle.text) };
}

function rememberHandle(request) {
  const sessionId = 'qual-session';
  const path = join(request.stateRoot, 'sessions', sessionId, 'session.jsonl');
  const text = JSON.stringify({
    cwd: request.workingDirectory,
    path,
    sessionId,
  });
  handle = { text, path, sessionId, cwd: request.workingDirectory };
}

function writeHeader(sessionId) {
  mkdirSync(dirname(handle.path), { recursive: true });
  writeFileSync(
    handle.path,
    `${JSON.stringify({ type: 'session', id: sessionId, cwd: handle.cwd })}\n`
  );
  persisted = true;
}

function settle(turnId, outcome, nativeHandle = pendingHandle()) {
  log({ op: 'settle', turnId, status: outcome.status });
  send({
    compactionEntryIds: [],
    event: 'turn_settled',
    nativeHandle,
    outcome,
    reasoningEffort: 'unknown',
    turnId,
  });
}

function complete(turnId) {
  writeHeader(handle.sessionId);
  settle(turnId, { status: 'completed', assistantText: `answer:${turnId}` }, readyHandle());
}

/** Logs every terminal before either frame is visible, so a fast first settlement cannot hide the later one. */
function emitSettlements(entries) {
  appendFileSync(
    join(dir, 'ops.jsonl'),
    `${entries
      .map((entry) =>
        JSON.stringify({ op: 'settle', turnId: entry.turnId, status: entry.outcome.status })
      )
      .join('\n')}\n`
  );
  channel.write(
    `${entries
      .map((entry) =>
        JSON.stringify({
          compactionEntryIds: [],
          event: 'turn_settled',
          nativeHandle: entry.nativeHandle ?? pendingHandle(),
          outcome: entry.outcome,
          reasoningEffort: 'unknown',
          turnId: entry.turnId,
        })
      )
      .join('\n')}\n`
  );
}

function exitClean() {
  channel.end();
  setTimeout(() => process.exit(0), 20);
}

function holdsTurn() {
  return (
    scenario === 'interrupt-proves' ||
    scenario === 'completion-wins' ||
    scenario === 'interrupt-holds' ||
    scenario === 'steer-accept' ||
    scenario === 'steer-wrong-turn' ||
    scenario === 'other-turn' ||
    scenario === 'noise'
  );
}

async function onInspect(request) {
  if (!opened) {
    if (scenario === 'startup-ok') {
      send({
        id: request.id,
        ok: true,
        result: { nativeHandle: pendingHandle(), state: 'idle', turnId: null },
      });
      return;
    }
    fail(request.id, 'invalid_state', 'Host is not open.');
    if (scenario === 'idle-self-exit') {
      await sleep(100);
      mark('voluntary-exit');
      process.exit(0);
    }
    return;
  }
  if (scenario === 'ready-mismatch') {
    const tampered = `${handle.text} `;
    send({
      id: request.id,
      ok: true,
      result: {
        nativeHandle: { state: 'ready', handle: tampered, digest: digest(tampered) },
        state: 'idle',
        turnId: null,
      },
    });
    return;
  }
  if (scenario === 'ready-unproved') {
    writeHeader('other-session');
    send({
      id: request.id,
      ok: true,
      result: { nativeHandle: readyHandle(), state: 'idle', turnId: null },
    });
    return;
  }
  send({
    id: request.id,
    ok: true,
    result: {
      nativeHandle: persisted ? readyHandle() : pendingHandle(),
      state: 'idle',
      turnId: null,
    },
  });
}

async function onOpen(request) {
  opened = request;
  rememberHandle(request);
  if (scenario === 'open-ready') {
    writeHeader(handle.sessionId);
    send({ id: request.id, ok: true, result: { nativeHandle: readyHandle() } });
    return;
  }
  send({ id: request.id, ok: true, result: { nativeHandle: pendingHandle() } });
}

async function onTurn(request) {
  if (!firstTurnId) firstTurnId = request.turnId;
  if (scenario === 'lost-before-ack') {
    mark('turn-seen');
    channel.end();
    return;
  }
  send({ id: request.id, ok: true, result: { state: 'started' } });
  if (scenario === 'disconnect') {
    mark('process-alive');
    await sleep(50);
    channel.end();
    return;
  }
  if (scenario === 'voluntary-exit') {
    mark('voluntary-exit');
    await sleep(50);
    process.exit(1);
  }
  if (scenario === 'replay-first-id' && request.turnId !== firstTurnId) {
    complete(firstTurnId);
    return;
  }
  if (scenario === 'late-old' && request.turnId !== firstTurnId) {
    settle(firstTurnId, { status: 'failed', reason: 'pi-prompt-failed' });
    complete(request.turnId);
    return;
  }
  if (scenario === 'other-turn') {
    settle('other-turn', { status: 'completed', assistantText: 'foreign' });
    mark('other-sent');
    await waitFile('proceed');
    complete(request.turnId);
    return;
  }
  if (scenario === 'noise') {
    send({
      data: { entries: [{ content: 'step', status: 'pending' }], type: 'plan' },
      event: 'native',
      turnId: request.turnId,
    });
    send({
      data: { output: 'independent', terminalId: 'term-1', type: 'terminal' },
      event: 'native',
      turnId: request.turnId,
    });
    send({
      data: { tasks: [{ id: 'bg-1' }], type: 'background' },
      event: 'native',
      turnId: request.turnId,
    });
    send({ event: 'idle', stopReason: 'end_turn' });
    mark('noise-sent');
    await waitFile('proceed');
    complete(request.turnId);
    return;
  }
  if (holdsTurn()) return;
  if (scenario === 'length') {
    settle(request.turnId, { status: 'length', reason: 'pi-length' });
    return;
  }
  if (scenario === 'length-malformed') {
    settle(request.turnId, { status: 'length' });
    return;
  }
  if (scenario === 'failed') {
    settle(request.turnId, { status: 'failed', reason: 'pi-prompt-failed' });
    return;
  }
  if (scenario === 'failed-with-text') {
    settle(request.turnId, {
      assistantText: 'looks done',
      reason: 'pi-prompt-failed',
      status: 'failed',
    });
    return;
  }
  if (scenario === 'duplicate-keep-first') {
    writeHeader(handle.sessionId);
    emitSettlements([
      {
        nativeHandle: readyHandle(),
        outcome: { status: 'completed', assistantText: `answer:${request.turnId}` },
        turnId: request.turnId,
      },
      {
        outcome: { status: 'failed', reason: 'pi-prompt-failed' },
        turnId: request.turnId,
      },
    ]);
    return;
  }
  if (scenario === 'duplicate-interrupt-first') {
    writeHeader(handle.sessionId);
    emitSettlements([
      {
        outcome: { reason: 'worker-interrupted', status: 'interrupted' },
        turnId: request.turnId,
      },
      {
        nativeHandle: readyHandle(),
        outcome: { status: 'completed', assistantText: `answer:${request.turnId}` },
        turnId: request.turnId,
      },
    ]);
    return;
  }
  if (scenario === 'freeze-completed') {
    writeHeader(handle.sessionId);
    emitSettlements([
      {
        nativeHandle: readyHandle(),
        outcome: { status: 'completed', assistantText: `answer:${request.turnId}` },
        turnId: request.turnId,
      },
      {
        outcome: { reason: 'worker-interrupted', status: 'interrupted' },
        turnId: request.turnId,
      },
    ]);
    return;
  }
  complete(request.turnId);
}

async function onSteer(request) {
  if (scenario === 'steer-wrong-turn') {
    send({
      id: request.id,
      ok: true,
      result: {
        disposition: 'accepted',
        input: request.input,
        inputDigest: request.inputDigest,
        inputItemId: request.inputItemId,
        turnId: 'turn-next',
      },
    });
    return;
  }
  if (scenario === 'steer-accept') {
    send({
      id: request.id,
      ok: true,
      result: {
        disposition: 'accepted',
        inputDigest: request.inputDigest,
        inputItemId: request.inputItemId,
        turnId: request.turnId,
      },
    });
    complete(request.turnId);
    return;
  }
  send({
    id: request.id,
    ok: true,
    result: {
      disposition: 'refused',
      inputDigest: request.inputDigest,
      inputItemId: request.inputItemId,
      reasonCode: 'stale',
      turnId: request.turnId,
    },
  });
}

async function onInterrupt(request) {
  if (scenario === 'completion-wins') {
    complete(request.turnId);
    send({ id: request.id, ok: true, result: { outcome: 'completed' } });
    return;
  }
  if (scenario === 'interrupt-holds') {
    send({ id: request.id, ok: true, result: { outcome: 'interrupted' } });
    mark('interrupt-acked');
    await waitFile('proceed');
    settle(request.turnId, { reason: 'worker-interrupted', status: 'interrupted' });
    return;
  }
  if (scenario === 'interrupt-proves') {
    settle(request.turnId, { reason: 'worker-interrupted', status: 'interrupted' });
    send({ id: request.id, ok: true, result: { outcome: 'interrupted' } });
    return;
  }
  send({ id: request.id, ok: true, result: { outcome: 'not_active' } });
}

async function onClose(request) {
  if (scenario === 'unproved-close') {
    fail(request.id, 'invalid_state', 'close unproved');
    exitClean();
    return;
  }
  if (scenario === 'hold-close') {
    mark('close-received');
    await waitFile('proceed');
    send({
      id: request.id,
      ok: true,
      result: { nativeHandle: pendingHandle(), state: 'closed' },
    });
    exitClean();
    return;
  }
  if (scenario === 'descendant-close') {
    const survivor = join(dir, 'survivor.json');
    const sleeper = join(dir, 'sleeper.mjs');
    writeFileSync(
      sleeper,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(survivor)}, JSON.stringify({ pid: process.pid }));\nsetInterval(() => undefined, 1000);\n`
    );
    const child = spawn(nodeBin, [sleeper], { stdio: 'ignore' });
    child.on('error', () => undefined);
    await waitFile('survivor.json');
    send({
      id: request.id,
      ok: true,
      result: { nativeHandle: pendingHandle(), state: 'closed' },
    });
    mark('close-acked');
    await waitFile('proceed');
    exitClean();
    return;
  }
  send({
    id: request.id,
    ok: true,
    result: { nativeHandle: pendingHandle(), state: 'closed' },
  });
  exitClean();
}

async function dispatch(request) {
  if (request.op === 'inspect') await onInspect(request);
  else if (request.op === 'open') await onOpen(request);
  else if (request.op === 'configure') send({ id: request.id, ok: true, result: {} });
  else if (request.op === 'turn') await onTurn(request);
  else if (request.op === 'steer') await onSteer(request);
  else if (request.op === 'interrupt') await onInterrupt(request);
  else if (request.op === 'close') await onClose(request);
  else fail(request.id ?? null, 'invalid_request', 'Request is invalid.');
}

async function pump() {
  if (draining) return;
  draining = true;
  try {
    while (pending.length > 0) {
      const request = pending.shift();
      try {
        await dispatch(request);
      } catch (error) {
        log({ op: 'host-error', message: error instanceof Error ? error.message : 'unknown' });
      }
    }
  } finally {
    draining = false;
    if (pending.length > 0) void pump();
  }
}

function enqueue(request) {
  log({
    op: typeof request.op === 'string' ? request.op : 'unknown',
    ...(typeof request.turnId === 'string' ? { turnId: request.turnId } : {}),
    ...(typeof request.prompt === 'string' ? { prompt: request.prompt } : {}),
    ...(typeof request.input === 'string' ? { input: request.input } : {}),
  });
  pending.push(request);
  void pump();
}

channel.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) {
      try {
        enqueue(JSON.parse(line));
      } catch {
        log({ op: 'bad-json' });
      }
    }
    newline = buffer.indexOf('\n');
  }
});
