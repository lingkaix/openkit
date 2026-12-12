/** Isolated scripted-peer fault probe for the OpenCode resident adapter. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { removePrivateTree } from '@openkit/storage';
import type { WorkerResidentSession, WorkerResidentTurnInput } from '../adapter-registry.js';
import { createOpenCodeAdapter, OPENCODE_PROVIDER_ID } from '../adapters/opencode.js';
import { LifecycleDeadline } from '../lifecycle-deadline.js';
import { cleanupOwnedDirectory, createOwnedDirectory } from '../process-supervisor.js';
import { probeDeadline } from './fault-probe-runner.js';

const scenario = process.argv[1] ?? '';
const reapedStop = scenario === 'reaped-stop' || scenario === 'reaped-stop-on-fault';
const ownedRoot = await createOwnedDirectory({ prefix: 'opencode-fault-' });
const root = ownedRoot.path;
for (const name of ['state', 'control', 'work', 'home']) mkdirSync(join(root, name));
const survivorFileName = 'setsid-survivor.json';
const survivorFile = join(root, survivorFileName);

const peerPath = join(root, 'peer.mjs');
writeFileSync(
  peerPath,
  `
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const mode = process.env.OPENCODE_FAULT_SCENARIO ?? '';
const dbPath = process.env.OPENCODE_DB ?? '';
const survivorPath = process.env.OPENCODE_SURVIVOR_FILE ?? '';
const sessionId = 'sess-1';
let prompted = false;
let selectedModel = 'probe-model';
let faultFired = false;

if (mode === 'reaped-stop' || mode === 'reaped-stop-on-fault') {
  const holderScript = [
    "const fs = require('node:fs');",
    "const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');",
    "const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\\\s+/);",
    "fs.writeFileSync(" + JSON.stringify(survivorPath) + ", JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));",
    "setInterval(() => {}, 1000);",
  ].join(' ');
  const intermediateScript = [
    "const { spawn } = require('node:child_process');",
    "const escapee = spawn(process.execPath, ['-e', " + JSON.stringify(holderScript) + "], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
    "escapee.unref();",
    "process.exit(0);",
  ].join(' ');
  // Double-fork + setsid() orphan keeps the inherited stdout/stderr write FDs. The binding subreaper must reap it before stop is proved.
  const launcher = spawn(process.execPath, ['-e', intermediateScript], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  launcher.unref();
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const method = (req.url ?? '').replace(/^\\/rpc\\//, '');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const reply = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (method === 'session.create') {
      if (dbPath) {
        mkdirSync(dirname(dbPath), { recursive: true });
        const db = new DatabaseSync(dbPath);
        try {
          db.exec('CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY);');
          db.prepare('INSERT OR REPLACE INTO session_v2 (id) VALUES (?)').run(sessionId);
        } finally {
          db.close();
        }
      }
      reply({ id: sessionId });
      return;
    }

    if (method === 'session.prompt') {
      prompted = true;
      reply({ id: 'user-1' });
      return;
    }

    if (method === 'session.interrupt') {
      if (mode === 'barrier-timeout' || mode === 'reaped-stop') {
        // Withhold the interrupt reply so absence is proved by stop, not by the ACK.
        return;
      }
      reply({ interrupted: true });
      return;
    }

    if (method === 'session.get') {
      if (prompted && !faultFired) {
        if (mode === 'drop' || mode === 'reaped-stop-on-fault') {
          faultFired = true;
          res.destroy();
          return;
        }
        if (mode === 'malformed-frame') {
          faultFired = true;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{not-valid-json');
          return;
        }
        if (mode === 'premature-close') {
          faultFired = true;
          process.exit(0);
        }
      }
      reply({
        id: sessionId,
        time: {},
        model: { id: selectedModel, providerID: ${JSON.stringify(OPENCODE_PROVIDER_ID)} },
      });
      return;
    }

    if (method === 'message.list') {
      if (prompted && mode === 'malformed-terminal') {
        faultFired = true;
        reply({ cursor: { next: 12345 }, data: [{ id: 'bad-row' }] });
        return;
      }
      reply({ cursor: {}, data: [] });
      return;
    }

    if (method === 'session.switchModel') {
      if (body?.model?.id) selectedModel = body.model.id;
      reply(null);
      return;
    }
    if (method === 'agent.get') {
      reply({ data: { permissions: [] } });
      return;
    }
    if (method === 'config.get') {
      reply([]);
      return;
    }
    if (method === 'model.list') {
      reply({
        data: [
          { id: 'probe-model', providerID: ${JSON.stringify(OPENCODE_PROVIDER_ID)}, enabled: true },
        ],
      });
      return;
    }
    if (method === 'mcp.list' || method === 'session.list') {
      reply({ cursor: {}, data: [] });
      return;
    }
    if (method === 'permission.list' || method === 'session.form.list') {
      reply([]);
      return;
    }
    reply(null);
  });
});

const startListening = () => {
  if ((mode === 'reaped-stop' || mode === 'reaped-stop-on-fault') && !existsSync(survivorPath)) {
    setTimeout(startListening, 10);
    return;
  }
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    process.stdout.write(\`server listening on http://127.0.0.1:\${port}\\n\`);
  });
};
startListening();

process.stdin.resume();
process.stdin.on('end', () => {
  server.close(() => process.exit(0));
});
`
);

function createScriptedHttpClientModule() {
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
          const text = await response.text();
          return JSON.parse(text);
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
  } as unknown as Awaited<
    ReturnType<NonNullable<NonNullable<Parameters<typeof createOpenCodeAdapter>[0]>['loadClient']>>
  >;
}

function observeSurvivor(filePath: string): {
  alive: boolean;
  pid?: number;
  reason: string;
  startTimeTicks?: string;
} {
  if (!existsSync(filePath)) return { alive: false, reason: 'no-file' };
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
    if (fields[19] !== startTimeTicks) {
      return { alive: false, pid, reason: 'start-time-mismatch', startTimeTicks };
    }
    if (fields[0] === 'Z') return { alive: false, pid, reason: 'zombie', startTimeTicks };
    return { alive: true, pid, reason: `state-${fields[0]}`, startTimeTicks };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    return { alive: false, pid, reason: code, startTimeTicks };
  }
}

function killVerifiedSurvivor(filePath: string): Promise<boolean> {
  if (!existsSync(filePath)) return Promise.resolve(true);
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
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ESRCH'
    ) {
      return Promise.resolve(true);
    }
  }
  return (async () => {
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
  })();
}

let session: WorkerResidentSession | undefined;
let postCleanupPath = root;
let probeCleanupDone = false;

try {
  const wrapperBinaryPath = join(root, 'fake-opencode-bin');
  writeFileSync(
    wrapperBinaryPath,
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(peerPath)}\n`,
    { mode: 0o700 }
  );
  const activeAdapter = createOpenCodeAdapter({
    loadClient: async () => createScriptedHttpClientModule(),
    resolveBinary: () => wrapperBinaryPath,
    stopTimeoutMs: 120,
    interruptTimeoutMs: 250,
    rpcTimeoutMs: 250,
  });

  session = await activeAdapter.openSession({
    agentSessionId: 'as_00000000-0000-7470-a067-62abbd7e1d59',
    controlRoot: join(root, 'control'),
    stateRoot: join(root, 'state'),
    environment: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(root, 'home'),
      TMPDIR: tmpdir(),
      OPENCODE_FAULT_SCENARIO: scenario,
      OPENCODE_SURVIVOR_FILE: survivorFile,
    },
    resumeReference: null,
    loopback: {
      inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
      inferenceCredential: 'synthetic-opencode-inference-credential',
      capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
      capabilityCredential: 'synthetic-opencode-capability-credential',
    },
  });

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
    turnId: 'tu_00000000-0000-7470-a067-62abbd7e1d59',
    turnInput: 'probe',
    runtimeCapture: {
      captureCoverage: { scope: 'workspace', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'snapshot',
    },
  };

  let recordedSurvivor: { pid: number; startTimeTicks: string } | undefined;
  if (reapedStop) {
    assert.equal(existsSync(survivorFile), true, 'setsid pipe-holder must be recorded before stop');
    recordedSurvivor = JSON.parse(readFileSync(survivorFile, 'utf8')) as {
      pid: number;
      startTimeTicks: string;
    };
    assert.equal(
      observeSurvivor(survivorFile).alive,
      true,
      'setsid escapee must be alive before stop'
    );
  }

  const active = await session.startTurn(input);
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

  if (scenario === 'barrier-timeout') {
    await active.interrupt(new LifecycleDeadline(350, 200));
  } else if (scenario === 'reaped-stop') {
    await active.interrupt(new LifecycleDeadline(300, 180));
  } else if (
    ![
      'drop',
      'malformed-frame',
      'malformed-terminal',
      'premature-close',
      'reaped-stop-on-fault',
    ].includes(scenario)
  ) {
    throw new Error(`Unknown OpenCode fault scenario: ${scenario}`);
  }

  const settled = await probeDeadline(observed, 5_000, 'timed-out' as const);
  assert.notEqual(settled, 'timed-out', 'fault settlement must complete within bound');

  assert.equal(outcome, 'fulfilled', 'proved fault stop must settle failed result');
  assert.equal(typeof settled === 'object' && settled?.status, 'failed');
  assert.equal(typeof settled === 'object' && settled?.assistantText, null);
  assert.equal(session.childState(), 'absent');
  assert.equal((await session.nativeHandle()).state, 'unknown');
  await assert.rejects(session.startTurn(input), 'binding must refuse reuse after fault');
  if (reapedStop) {
    const survivor = observeSurvivor(survivorFile);
    assert.equal(survivor.alive, false, 'setsid escapee must be gone after proved stop');
    assert.equal(survivor.pid, recordedSurvivor?.pid);
    assert.ok(
      survivor.reason === 'ENOENT' || survivor.reason === 'start-time-mismatch',
      `setsid escapee must leave no live process, got ${survivor.reason}`
    );
    const evidence = session.nativeEvidence?.();
    assert.equal(evidence?.processExited, true);
    assert.equal(evidence?.pipesDrained, true, 'proved stop must drain the inherited pipes');
    const dirResult = await cleanupOwnedDirectory(ownedRoot, { stopProved: true });
    probeCleanupDone = true;
    postCleanupPath = dirResult.path;
    assert.equal(dirResult.cleaned, true, 'proved stop allows owned directory cleanup');
    assert.equal(dirResult.status, 'cleaned');
    assert.equal(existsSync(dirResult.path), false);
  }

  console.log('PROBE-PASS scripted-peer opencode', scenario);
} finally {
  await session?.close().catch(() => undefined);
  const stopProved = session?.childState() === 'absent';
  if (!probeCleanupDone) {
    const dirResult = await cleanupOwnedDirectory(ownedRoot, { stopProved });
    postCleanupPath = dirResult.path;
  }
  if (reapedStop && existsSync(postCleanupPath)) {
    const gone = await killVerifiedSurvivor(join(postCleanupPath, survivorFileName));
    if (gone) await removePrivateTree(postCleanupPath);
  }
}
