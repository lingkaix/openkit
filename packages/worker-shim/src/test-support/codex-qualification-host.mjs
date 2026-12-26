#!/usr/bin/env node
/**
 * Scripted Codex App Server for admission qualification. JSON-RPC on stdio.
 * No network, no model, no container. CODEX_QUAL_SCENARIO selects the fault.
 */

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const scenario = process.env.CODEX_QUAL_SCENARIO ?? 'complete';
const dir = process.env.CODEX_QUAL_DIR ?? '';
const nodeBin = process.env.CODEX_QUAL_NODE || process.execPath;
const threadId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const rolloutPath = join(dir, 'rollout.jsonl');

let buffer = '';
let turnSeq = 0;
let firstTurnId = null;
let activeTurnId = null;
let lastPrompt = '';
const turns = [];

writeFileSync(join(dir, 'host.pid'), `${process.pid}\n`);
writeRollout();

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
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function writeRollout() {
  mkdirSync(dirname(rolloutPath), { recursive: true });
  writeFileSync(
    rolloutPath,
    `${JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: threadId, history_mode: 'paginated', cli_version: '0.169.0' },
    })}\n`
  );
}

function holdsTurn() {
  return (
    turnSeq === 1 &&
    (scenario === 'interrupt-proves' ||
      scenario === 'completion-wins' ||
      scenario === 'interrupt-holds' ||
      scenario === 'steer-accept' ||
      scenario === 'steer-wrong-turn' ||
      scenario === 'other-turn' ||
      scenario === 'noise')
  );
}

function completeTurn(turnId, text) {
  const turn = {
    id: turnId,
    status: 'completed',
    items: [{ type: 'agentMessage', text }],
  };
  turns.push({ id: turnId, status: 'completed', input: lastPrompt, text });
  log({ op: 'settle', turnId, status: 'completed' });
  send({ method: 'turn/completed', params: { threadId, turnId, turn } });
}

function settleTurn(turnId, status, extra = {}) {
  const turn = { id: turnId, status, items: extra.items ?? [], ...extra.turn };
  turns.push({ id: turnId, status, input: lastPrompt, text: extra.text ?? null });
  log({ op: 'settle', turnId, status });
  send({ method: 'turn/completed', params: { threadId, turnId, turn } });
}

async function spawnSurvivor() {
  const survivor = join(dir, 'survivor.json');
  const sleeper = join(dir, 'sleeper.mjs');
  writeFileSync(
    sleeper,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(survivor)}, JSON.stringify({ pid: process.pid }));\nsetInterval(() => undefined, 1000);\n`
  );
  const child = spawn(nodeBin, [sleeper], { stdio: 'ignore' });
  child.on('error', () => undefined);
  await waitFile('survivor.json');
}

async function onRequest(msg) {
  const method = msg.method;
  log({
    op: method,
    ...(typeof msg.params?.input?.[0]?.text === 'string'
      ? { prompt: msg.params.input[0].text }
      : {}),
    ...(typeof msg.params?.expectedTurnId === 'string'
      ? { turnId: msg.params.expectedTurnId }
      : {}),
  });

  if (method === 'initialize') {
    if (scenario === 'startup-fail') {
      send({ id: msg.id, error: { code: -32000, message: 'initialize failed' } });
      return;
    }
    send({ id: msg.id, result: {} });
    if (scenario === 'idle-self-exit') {
      await waitFile('exit-now');
      mark('voluntary-exit');
      process.exit(0);
    }
    return;
  }
  if (method === 'config/read') {
    send({ id: msg.id, result: { config: { mcp_servers: {} } } });
    return;
  }
  if (method === 'skills/extraRoots/set') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (method === 'thread/start') {
    const thread = { id: threadId };
    if (scenario !== 'ready-mismatch') thread.path = rolloutPath;
    send({ id: msg.id, result: { thread } });
    return;
  }
  if (method === 'thread/read') {
    send({
      id: msg.id,
      result: {
        thread: {
          id: threadId,
          historyMode: 'paginated',
          turns: turns.map((turn) => ({
            id: turn.id,
            status: turn.status,
            items: [
              { type: 'userMessage', content: [{ type: 'text', text: turn.input }] },
              ...(turn.text ? [{ type: 'agentMessage', text: turn.text }] : []),
            ],
          })),
        },
      },
    });
    return;
  }
  if (method === 'turn/start') {
    turnSeq += 1;
    const turnId = `tu_00000000-0000-7000-8000-${String(turnSeq).padStart(12, '0')}`;
    lastPrompt = msg.params?.input?.[0]?.text ?? '';
    if (!firstTurnId) firstTurnId = turnId;
    activeTurnId = turnId;
    log({ op: 'turn', turnId, prompt: lastPrompt });
    if (scenario === 'lost-before-ack') {
      mark('turn-seen');
      process.stdout.end();
      return;
    }
    if (scenario === 'missing-turn-id') {
      send({ id: msg.id, result: { turn: { status: 'inProgress', items: [] } } });
      return;
    }
    send({
      id: msg.id,
      result: { turn: { id: turnId, status: 'inProgress', items: [] } },
    });
    if (scenario === 'disconnect') {
      mark('process-alive');
      await sleep(50);
      process.stdout.end();
      return;
    }
    if (scenario === 'voluntary-exit') {
      mark('voluntary-exit');
      await sleep(50);
      process.exit(1);
    }
    if (scenario === 'replay-first-id' && turnId !== firstTurnId) {
      await waitFile('turn-accepted');
      completeTurn(firstTurnId, `answer:${firstTurnId}`);
      return;
    }
    if (scenario === 'late-old' && turnId !== firstTurnId) {
      settleTurn(firstTurnId, 'failed');
      completeTurn(turnId, `answer:${turnId}`);
      return;
    }
    if (scenario === 'other-turn') {
      await waitFile('turn-accepted');
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turnId: 'tu_foreign',
          turn: {
            id: 'tu_foreign',
            status: 'completed',
            items: [{ type: 'agentMessage', text: 'foreign' }],
          },
        },
      });
      mark('other-sent');
      await waitFile('proceed');
      completeTurn(turnId, `answer:${turnId}`);
      return;
    }
    if (scenario === 'noise') {
      send({ method: 'turn/plan/updated', params: { threadId, turnId } });
      send({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId } });
      send({ method: 'thread/status/changed', params: { threadId, status: 'idle' } });
      mark('noise-sent');
      await waitFile('proceed');
      completeTurn(turnId, `answer:${turnId}`);
      return;
    }
    if (holdsTurn()) return;
    if (scenario === 'length') {
      settleTurn(turnId, 'failed', {
        turn: { error: { message: 'limit', codexErrorInfo: 'contextWindowExceeded' } },
      });
      return;
    }
    if (scenario === 'length-malformed') {
      settleTurn(turnId, 'completed', {
        turn: { error: { message: 'limit', codexErrorInfo: 'contextWindowExceeded' } },
        items: [{ type: 'agentMessage', text: 'partial' }],
      });
      return;
    }
    if (scenario === 'failed') {
      settleTurn(turnId, 'failed');
      return;
    }
    if (scenario === 'failed-with-text') {
      settleTurn(turnId, 'failed', { items: [{ type: 'agentMessage', text: 'looks done' }] });
      return;
    }
    if (scenario === 'duplicate-interrupt-first') {
      log({ op: 'settle', turnId, status: 'interrupted' });
      log({ op: 'settle', turnId, status: 'completed' });
      send({
        method: 'turn/completed',
        params: { threadId, turnId, turn: { id: turnId, status: 'interrupted', items: [] } },
      });
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turnId,
          turn: {
            id: turnId,
            status: 'completed',
            items: [{ type: 'agentMessage', text: `answer:${turnId}` }],
          },
        },
      });
      return;
    }
    if (scenario === 'duplicate-keep-first') {
      await waitFile('turn-accepted');
      log({ op: 'settle', turnId, status: 'completed' });
      log({ op: 'settle', turnId, status: 'failed' });
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turnId,
          turn: {
            id: turnId,
            status: 'completed',
            items: [{ type: 'agentMessage', text: `answer:${turnId}` }],
          },
        },
      });
      send({
        method: 'turn/completed',
        params: { threadId, turnId, turn: { id: turnId, status: 'failed', items: [] } },
      });
      return;
    }
    if (scenario === 'freeze-completed') {
      await waitFile('turn-accepted');
      completeTurn(turnId, `answer:${turnId}`);
      log({ op: 'settle', turnId, status: 'interrupted' });
      send({
        method: 'turn/completed',
        params: { threadId, turnId, turn: { id: turnId, status: 'interrupted', items: [] } },
      });
      return;
    }
    completeTurn(turnId, `answer:${turnId}`);
    return;
  }
  if (method === 'turn/steer') {
    if (scenario === 'steer-wrong-turn') {
      send({ id: msg.id, result: { turnId: 'tu_other' } });
      return;
    }
    send({ id: msg.id, result: { turnId: msg.params?.expectedTurnId } });
    if (scenario === 'steer-accept' && activeTurnId)
      completeTurn(activeTurnId, `answer:${activeTurnId}`);
    return;
  }
  if (method === 'turn/interrupt') {
    if (scenario === 'completion-wins' && activeTurnId) {
      completeTurn(activeTurnId, `answer:${activeTurnId}`);
      send({ id: msg.id, result: {} });
      return;
    }
    if (scenario === 'interrupt-holds') {
      send({ id: msg.id, result: {} });
      mark('interrupt-acked');
      await waitFile('proceed');
      if (activeTurnId) settleTurn(activeTurnId, 'interrupted');
      return;
    }
    send({ id: msg.id, result: {} });
    if (activeTurnId) settleTurn(activeTurnId, 'interrupted');
    return;
  }
  send({ id: msg.id, result: {} });
}

async function onClose() {
  if (scenario === 'unproved-close') {
    mark('close-received');
    return;
  }
  if (scenario === 'hold-close') {
    mark('close-received');
    await waitFile('proceed');
    process.exit(0);
    return;
  }
  if (scenario === 'descendant-close') {
    await spawnSurvivor();
    mark('close-acked');
    await waitFile('proceed');
    process.exit(0);
    return;
  }
  process.exit(0);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl < 0) break;
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log({ op: 'bad-json' });
      continue;
    }
    if (msg.id == null || typeof msg.method !== 'string') {
      log({ op: typeof msg.method === 'string' ? msg.method : 'notify' });
      continue;
    }
    void onRequest(msg);
  }
});
process.stdin.on('end', () => {
  void onClose();
});
process.on('SIGTERM', () => {
  void onClose();
});
setInterval(() => undefined, 1_000);
