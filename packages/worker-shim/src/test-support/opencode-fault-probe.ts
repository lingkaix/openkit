/** Isolated scripted-peer fault probe for the OpenCode resident adapter. */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerResidentSession, WorkerResidentTurnInput } from '../adapter-registry.js';
import { createOpenCodeAdapter, OPENCODE_PROVIDER_ID } from '../adapters/opencode.js';
import { LifecycleDeadline } from '../lifecycle-deadline.js';
import { probeDeadline } from './fault-probe-runner.js';

const scenario = process.argv[1] ?? '';
const root = mkdtempSync(join(tmpdir(), 'opencode-fault-'));
for (const name of ['state', 'control', 'work', 'home']) mkdirSync(join(root, name));

const peerPath = join(root, 'peer.mjs');
writeFileSync(
  peerPath,
  `
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const mode = process.env.OPENCODE_FAULT_SCENARIO ?? '';
const dbPath = process.env.OPENCODE_DB ?? '';
const sessionId = 'sess-1';
let prompted = false;
let selectedModel = 'probe-model';
let faultFired = false;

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
      if (mode === 'barrier-timeout' || mode === 'unproved-stop') {
        // Deliberately withhold interrupt reply to exercise the barrier deadline.
        return;
      }
      reply({ interrupted: true });
      return;
    }

    if (method === 'session.get') {
      if (prompted && !faultFired) {
        if (mode === 'drop' || mode === 'unproved-stop-on-fault') {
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

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  process.stdout.write(\`server listening on http://127.0.0.1:\${port}\\n\`);
});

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

let session: WorkerResidentSession | undefined;
let child: ChildProcess | undefined;
let realKill: ChildProcess['kill'] | undefined;

try {
  const adapter = createOpenCodeAdapter({
    loadClient: async () => createScriptedHttpClientModule(),
    resolveBinary: () => process.execPath,
    stopTimeoutMs: 120,
    interruptTimeoutMs: 250,
    rpcTimeoutMs: 250,
    spawnServer: (_binary, _args, options) => {
      const spawned = spawn(process.execPath, [peerPath], {
        cwd: options.cwd,
        env: { ...options.env, OPENCODE_FAULT_SCENARIO: scenario },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = spawned;
      realKill = spawned.kill.bind(spawned);
      return spawned;
    },
  });

  session = await adapter.openSession({
    agentSessionId: 'as_00000000-0000-7470-a067-62abbd7e1d59',
    controlRoot: join(root, 'control'),
    stateRoot: join(root, 'state'),
    environment: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(root, 'home'),
      TMPDIR: tmpdir(),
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

  assert.ok(child && realKill, 'scripted OpenCode peer must be spawned');
  const unproved = scenario === 'unproved-stop' || scenario === 'unproved-stop-on-fault';
  if (unproved) {
    child.kill = (() => true) as ChildProcess['kill'];
    if (child.stdin) child.stdin.end = (() => child!.stdin!) as never;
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
  } else if (scenario === 'unproved-stop') {
    await assert.rejects(active.interrupt(new LifecycleDeadline(300, 180)));
  } else if (
    ![
      'drop',
      'malformed-frame',
      'malformed-terminal',
      'premature-close',
      'unproved-stop-on-fault',
    ].includes(scenario)
  ) {
    throw new Error(`Unknown OpenCode fault scenario: ${scenario}`);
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
  } else {
    assert.equal(outcome, 'fulfilled', 'proved fault stop must settle failed result');
    assert.equal(typeof settled === 'object' && settled?.status, 'failed');
    assert.equal(typeof settled === 'object' && settled?.assistantText, null);
    assert.equal(session.childState(), 'absent');
    assert.equal((await session.nativeHandle()).state, 'unknown');
    await assert.rejects(session.startTurn(input), 'binding must refuse reuse after fault');
  }

  console.log('PROBE-PASS scripted-peer opencode', scenario);
} finally {
  if (child && realKill && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()));
    realKill('SIGKILL');
    await probeDeadline(exited, 2_000, undefined);
  }
  await session?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
