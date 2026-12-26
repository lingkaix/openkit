#!/usr/bin/env node
/**
 * Scripted OpenCode server for admission qualification. HTTP JSON on loopback.
 * No network beyond 127.0.0.1, no model, no container. OPENCODE_QUAL_SCENARIO selects the fault.
 */

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const scenario = process.env.OPENCODE_QUAL_SCENARIO ?? 'complete';
const dir = process.env.OPENCODE_QUAL_DIR ?? '';
const nodeBin = process.env.OPENCODE_QUAL_NODE || process.execPath;
const dbPath = process.env.OPENCODE_DB ?? '';
const sessionId = 'sess-qual-1';

let promptSeq = 0;
let firstPromptId = null;
let selectedModel = 'logical-a';
let idleAt = 0;
let outcome;
const messages = [];

writeFileSync(join(dir, 'host.pid'), `${process.pid}\n`);

function log(entry) {
  appendFileSync(join(dir, 'ops.jsonl'), `${JSON.stringify(entry)}\n`);
}

function mark(name) {
  writeFileSync(join(dir, name), '1');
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

function writeSessionRow() {
  if (!dbPath) return;
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY);');
    db.prepare('INSERT OR REPLACE INTO session_v2 (id) VALUES (?)').run(sessionId);
  } finally {
    db.close();
  }
}

function holdsTurn() {
  return (
    scenario === 'interrupt-proves' ||
    scenario === 'completion-wins' ||
    scenario === 'interrupt-holds' ||
    scenario === 'other-turn' ||
    scenario === 'noise' ||
    scenario === 'stale-idle' ||
    scenario === 'duplicate-interrupt-first'
  );
}

function settle(promptId, kind, text) {
  const assistantId = `asst-${promptId}`;
  if (kind === 'completed') {
    messages.push({
      id: assistantId,
      type: 'assistant',
      finish: 'stop',
      content: [{ type: 'text', text }],
    });
    messages.push({ id: `idle-${promptId}`, type: 'idle', outcome: 'succeeded' });
    outcome = 'succeeded';
  } else if (kind === 'length') {
    messages.push({
      id: assistantId,
      type: 'assistant',
      finish: 'length',
      content: [{ type: 'text', text: text ?? 'partial' }],
    });
    messages.push({ id: `idle-${promptId}`, type: 'idle', outcome: 'succeeded' });
    outcome = 'succeeded';
  } else if (kind === 'failed') {
    messages.push({
      id: assistantId,
      type: 'assistant',
      finish: 'error',
      error: { message: 'native failed' },
      content: text ? [{ type: 'text', text }] : [],
    });
    messages.push({ id: `idle-${promptId}`, type: 'idle', outcome: 'failed' });
    outcome = 'failed';
  } else if (kind === 'interrupted') {
    messages.push({ id: `idle-${promptId}`, type: 'idle', outcome: 'interrupted' });
    outcome = 'interrupted';
  }
  idleAt = Date.now();
  log({ op: 'settle', turnId: promptId, status: kind });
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

async function handle(method, body) {
  log({
    op: method,
    ...(typeof body?.text === 'string' ? { prompt: body.text } : {}),
  });
  if (method === 'session.create') {
    if (scenario === 'startup-fail') return { id: '' };
    writeSessionRow();
    if (scenario === 'idle-self-exit') {
      setTimeout(() => {
        mark('voluntary-exit');
        process.exit(0);
      }, 100);
    }
    return { id: sessionId };
  }
  if (method === 'session.get') {
    if (scenario === 'stale-idle' && promptSeq > 0 && !existsSync(join(dir, 'proceed'))) {
      mark('stale-idle-seen');
      return {
        id: sessionId,
        time: { idle: 1 },
        outcome: 'succeeded',
        model: { id: selectedModel, providerID: 'openkit-worker-inference' },
      };
    }
    return {
      id: scenario === 'ready-mismatch' ? 'sess-other' : sessionId,
      time: idleAt ? { idle: idleAt } : {},
      ...(outcome ? { outcome } : {}),
      model: { id: selectedModel, providerID: 'openkit-worker-inference' },
    };
  }
  if (method === 'session.prompt') {
    promptSeq += 1;
    const promptId = `user-${promptSeq}`;
    if (!firstPromptId) firstPromptId = promptId;
    messages.push({ id: promptId, type: 'user', text: body?.text ?? '' });
    idleAt = 0;
    outcome = undefined;
    log({ op: 'turn', turnId: promptId, prompt: body?.text ?? '' });
    if (scenario === 'lost-before-ack') {
      mark('turn-seen');
      return new Promise(() => undefined);
    }
    if (scenario === 'missing-prompt-id') return {};
    if (scenario === 'disconnect') {
      mark('process-alive');
      setTimeout(() => server.close(), 50);
      return { id: promptId };
    }
    if (scenario === 'voluntary-exit') {
      mark('voluntary-exit');
      setTimeout(() => process.exit(1), 50);
      return { id: promptId };
    }
    if (scenario === 'replay-first-id' && promptId !== firstPromptId) {
      settle(firstPromptId, 'completed', `answer:${firstPromptId}`);
      return { id: promptId };
    }
    if (scenario === 'late-old') {
      settle(promptId, 'completed', `answer:${promptId}`);
      if (promptId === firstPromptId) {
        void waitFile('alter-boundary').then(() => {
          messages.push({
            id: 'late-final',
            type: 'assistant',
            finish: 'stop',
            content: [{ type: 'text', text: 'late' }],
          });
          log({ op: 'settle', turnId: firstPromptId, status: 'failed' });
          mark('alter-boundary-seen');
        });
      }
      return { id: promptId };
    }
    if (scenario === 'other-turn') {
      messages.push({ id: 'user-foreign', type: 'user', text: 'foreign' });
      mark('other-sent');
      void waitFile('proceed').then(() => {
        messages.pop();
        settle(promptId, 'completed', `answer:${promptId}`);
      });
      return { id: promptId };
    }
    if (scenario === 'noise') {
      messages.push({ id: `plan-${promptId}`, type: 'compaction' });
      messages.push({ id: `shell-${promptId}`, type: 'shell' });
      mark('noise-sent');
      void waitFile('proceed').then(() => settle(promptId, 'completed', `answer:${promptId}`));
      return { id: promptId };
    }
    if (scenario === 'stale-idle') {
      mark('stale-idle-armed');
      void waitFile('proceed').then(() => settle(promptId, 'completed', `answer:${promptId}`));
      return { id: promptId };
    }
    if (holdsTurn()) return { id: promptId };
    if (scenario === 'length') settle(promptId, 'length');
    else if (scenario === 'length-malformed') {
      messages.push({
        id: `asst-${promptId}`,
        type: 'assistant',
        finish: 'unknown',
        content: [{ type: 'text', text: 'partial' }],
      });
      messages.push({ id: `idle-${promptId}`, type: 'idle', outcome: 'succeeded' });
      idleAt = Date.now();
      outcome = 'succeeded';
      log({ op: 'settle', turnId: promptId, status: 'malformed' });
    } else if (scenario === 'failed') settle(promptId, 'failed');
    else if (scenario === 'failed-with-text') settle(promptId, 'failed', 'looks done');
    else if (scenario === 'duplicate-keep-first') {
      settle(promptId, 'completed', `answer:${promptId}`);
      messages.push({ id: `idle-dup-${promptId}`, type: 'idle', outcome: 'failed' });
    } else if (scenario === 'freeze-completed') {
      settle(promptId, 'completed', `answer:${promptId}`);
      void waitFile('later-interrupt').then(() => {
        messages.push({
          id: `idle-late-${promptId}`,
          type: 'idle',
          outcome: 'interrupted',
        });
        log({ op: 'settle', turnId: promptId, status: 'interrupted' });
        mark('later-interrupt-seen');
      });
    } else settle(promptId, 'completed', `answer:${promptId}`);
    return { id: promptId };
  }
  if (method === 'session.interrupt') {
    const promptId = `user-${promptSeq}`;
    if (scenario === 'completion-wins') {
      settle(promptId, 'completed', `answer:${promptId}`);
      return { interrupted: true };
    }
    if (scenario === 'interrupt-holds') {
      mark('interrupt-acked');
      void waitFile('proceed').then(() => settle(promptId, 'interrupted'));
      return { interrupted: true };
    }
    settle(promptId, 'interrupted');
    if (scenario === 'duplicate-interrupt-first') {
      messages.push({
        id: `asst-${promptId}`,
        type: 'assistant',
        finish: 'stop',
        content: [{ type: 'text', text: `answer:${promptId}` }],
      });
      messages.push({ id: `idle-dup-${promptId}`, type: 'idle', outcome: 'succeeded' });
    }
    return { interrupted: true };
  }
  if (method === 'message.list') {
    const data = body?.order === 'asc' ? [...messages] : [...messages].reverse();
    return { cursor: {}, data };
  }
  if (method === 'session.switchModel') {
    if (body?.model?.id) selectedModel = body.model.id;
    return null;
  }
  if (method === 'agent.get') return { data: { permissions: [] } };
  if (method === 'config.get') return [];
  if (method === 'model.list') {
    return {
      data: [{ id: 'logical-a', providerID: 'openkit-worker-inference', enabled: true }],
    };
  }
  if (method === 'mcp.list' || method === 'session.list') return { cursor: {}, data: [] };
  if (method === 'permission.list' || method === 'session.form.list') return [];
  return null;
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const method = (req.url ?? '').replace(/^\/rpc\//, '');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    void handle(method, body).then((value) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value ?? null));
    });
  });
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  process.stdout.write(`server listening on http://127.0.0.1:${port}\n`);
});

async function onClose() {
  if (scenario === 'unproved-close') {
    mark('close-received');
    return;
  }
  if (scenario === 'hold-close') {
    mark('close-received');
    await waitFile('proceed');
    server.close(() => process.exit(0));
    return;
  }
  if (scenario === 'descendant-close') {
    await spawnSurvivor();
    mark('close-acked');
    await waitFile('proceed');
    server.close(() => process.exit(0));
    return;
  }
  server.close(() => process.exit(0));
}

process.stdin.resume();
process.stdin.on('end', () => {
  void onClose();
});
process.on('SIGTERM', () => {
  void onClose();
});
setInterval(() => undefined, 1_000);
