// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION } from '../packages/protocol/dist/index.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
// Contract: Agent Operator Skill (`legacy:docs/specs/20260910-agent_operator_skill.md`) keeps
// long Knowledge maintenance work on one finite extended transport while ordinary operations keep
// their finite default budget. The child CLI runs on a compressed controlled clock so the socket
// observation proves the ordering without spending hundreds of wall-clock seconds.
test('CLI admits one 330-second KM response and keeps ordinary calls at the default budget', {
  timeout: 20_000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-cli-km-budget-'));
  const requests = [];
  const replied = [];
  const replyStates = [];
  const timers = new Set();
  const children = [];
  const compressionScale = 150;
  const undiciModule = import.meta.resolve('undici');
  const timeCompression = join(root, 'compress-time.mjs');
  writeFileSync(
    timeCompression,
    [
      `const compressionScale = ${compressionScale};`,
      `const nativeSetTimeout = globalThis.setTimeout;`,
      `const nativeClearTimeout = globalThis.clearTimeout;`,
      `const handles = new WeakMap();`,
      `let activeChain = null;`,
      `globalThis.setTimeout = (callback, delay, ...args) => {`,
      `  if (typeof callback !== 'function' || typeof delay !== 'number' || !Number.isFinite(delay) || delay <= 1) {`,
      `    return nativeSetTimeout(callback, delay, ...args);`,
      `  }`,
      `  const stepMs = delay / compressionScale;`,
      `  let inner = null;`,
      `  let unrefed = false;`,
      `  let running = false;`,
      `  let targetAt = 0;`,
      `  let currentNextAt = null;`,
      `  let armedDeadline = null;`,
      `  const cancel = () => {`,
      `    armedDeadline = null;`,
      `    if (inner === null) return;`,
      `    nativeClearTimeout(inner);`,
      `    inner = null;`,
      `  };`,
      `  const schedule = (deadline) => {`,
      `    const remaining = deadline - performance.now();`,
      `    inner = nativeSetTimeout(fire, Math.max(1, Math.ceil(remaining)));`,
      `    if (unrefed) inner.unref();`,
      `  };`,
      `  const fire = () => {`,
      `    inner = null;`,
      `    running = true;`,
      `    const wakeAt = performance.now();`,
      `    try {`,
      `      while (true) {`,
      `        armedDeadline = null;`,
      `        const previousChain = activeChain;`,
      `        currentNextAt = targetAt + stepMs;`,
      `        activeChain = { callback, delay, nextAt: currentNextAt };`,
      `        try {`,
      `          callback(...args);`,
      `        } finally {`,
      `          currentNextAt = null;`,
      `          activeChain = previousChain;`,
      `        }`,
      `        if (armedDeadline === null) return;`,
      `        if (armedDeadline > wakeAt) {`,
      `          schedule(armedDeadline);`,
      `          return;`,
      `        }`,
      `      }`,
      `    } finally {`,
      `      running = false;`,
      `    }`,
      `  };`,
      `  const arm = (deadline) => {`,
      `    cancel();`,
      `    targetAt = deadline;`,
      `    if (running) {`,
      `      armedDeadline = deadline;`,
      `      return;`,
      `    }`,
      `    schedule(deadline);`,
      `  };`,
      `  const handle = {`,
      `    ref() {`,
      `      unrefed = false;`,
      `      inner?.ref();`,
      `      return handle;`,
      `    },`,
      `    unref() {`,
      `      unrefed = true;`,
      `      inner?.unref();`,
      `      return handle;`,
      `    },`,
      `    hasRef() {`,
      `      return !unrefed;`,
      `    },`,
      `    refresh() {`,
      `      arm(currentNextAt !== null ? currentNextAt : performance.now() + stepMs);`,
      `      return handle;`,
      `    },`,
      `    [Symbol.dispose]() {`,
      `      cancel();`,
      `    },`,
      `  };`,
      `  handles.set(handle, cancel);`,
      `  const initialDeadline =`,
      `    activeChain !== null && activeChain.callback === callback && activeChain.delay === delay`,
      `      ? activeChain.nextAt`,
      `      : performance.now() + stepMs;`,
      `  arm(initialDeadline);`,
      `  return handle;`,
      `};`,
      `globalThis.clearTimeout = (timer) => {`,
      `  const cancel = timer && typeof timer === 'object' ? handles.get(timer) : undefined;`,
      `  if (cancel) cancel();`,
      `  else nativeClearTimeout(timer);`,
      `};`,
      `const { fetch } = await import(${JSON.stringify(undiciModule)});`,
      `globalThis.fetch = (resource, options) => fetch(resource, options);`,
      '',
    ].join('\n')
  );
  const maintenance = {
    threadId: 'th_00000000-0000-7000-8000-000000000001',
    turnId: 'tu_00000000-0000-7000-8000-000000000001',
    outcome: 'no-change',
    notebookRevision: 'a'.repeat(40),
    summary: 'The overview is current.',
  };
  const server = createServer(async (request, response) => {
    if (request.url === '/api/meta' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: [],
          eventFamilies: [],
        })
      );
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({ path: request.url, body: body ? JSON.parse(body) : null });
    let replyTimerFired = false;
    const timer = setTimeout(() => {
      replyTimerFired = true;
      timers.delete(timer);
      replied.push(request.url);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(request.url.endsWith('/knowledge.maintain') ? maintenance : []));
    }, 330_000 / compressionScale);
    timers.add(timer);
    response.once('close', () => {
      replyStates.push({ path: request.url, replyTimerFired });
      clearTimeout(timer);
      timers.delete(timer);
    });
  });
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const requestId = '00000000-0000-4000-8000-000000000001';
  const cases = [
    {
      operation: 'knowledge.maintain',
      input: {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        requestId,
        instruction: 'Inspect the overview.',
      },
    },
    { operation: 'workspace.list', input: {} },
  ];
  const results = await Promise.all(
    cases.map(async ({ operation, input }) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          timeCompression,
          join(repoRoot, 'skills/openkit-cli.mjs'),
          'ops',
          'call',
          operation,
          '--input',
          '-',
        ],
        {
          cwd: root,
          // An invented fixture token avoids every OS credential-store read; no real credential enters the test.
          env: {
            HOME: root,
            XDG_CONFIG_HOME: root,
            PATH: root,
            OPENKIT_NANOCORE_URL: endpoint,
            OPENKIT_NANOCORE_TOKEN: 'okt_FAKE_08ee',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 15_000,
        }
      );
      children.push(child);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      const completed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ operation, code, signal, stdout, stderr }));
      });
      child.stdin.end(JSON.stringify(input));
      return completed;
    })
  );
  // Check the unrelated-path control even when the intended KM assertion is RED.
  await t.test('unrelated calls retain their default finite transport budget without retry', () => {
    const ordinary = results.find((result) => result.operation === 'workspace.list');
    assert.equal(ordinary.signal, null, ordinary.stderr);
    assert.equal(ordinary.code, 3, ordinary.stdout);
    assert.equal(JSON.parse(ordinary.stdout).error.code, 'connection_failed');
    assert.equal(requests.filter((request) => request.path.endsWith('/workspace.list')).length, 1);
    assert.deepEqual(
      replyStates
        .filter((state) => state.path.endsWith('/workspace.list'))
        .map((state) => state.replyTimerFired),
      [false]
    );
    assert.equal(replied.includes('/api/app/operations/workspace.list'), false);
  });
  await t.test(
    'KM receives the delayed response once instead of the default headers timeout [legacy:docs/specs/20260910-agent_operator_skill.md]',
    () => {
      const km = results.find((result) => result.operation === 'knowledge.maintain');
      assert.equal(km.signal, null, km.stderr);
      assert.equal(
        requests.filter((request) => request.path.endsWith('/knowledge.maintain')).length,
        1
      );
      assert.equal(km.code, 0, km.stdout);
      const envelope = JSON.parse(km.stdout);
      assert.equal(envelope.ok, true);
      assert.deepEqual(envelope.data, maintenance);
      assert.equal(envelope.requestId, requestId);
      assert.deepEqual(
        replyStates
          .filter((state) => state.path.endsWith('/knowledge.maintain'))
          .map((state) => state.replyTimerFired),
        [true]
      );
      assert.equal(replied.includes('/api/app/operations/knowledge.maintain'), true);
    }
  );
});
