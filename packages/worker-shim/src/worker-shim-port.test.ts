import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerResidentAdapter } from './adapter-registry.js';
import { WorkerShim } from './harness.js';
import type { SandboxIntegrationClient } from './integration-client.js';
import type {
  WorkerShimDesiredSet,
  WorkerShimInventory,
  WorkerShimOperationKey,
  WorkerShimReceipt,
  WorkerShimSession,
  WorkerShimStart,
  WorkerShimTurnInput,
} from './worker-shim-port.js';

const WORKSPACE_ID = 'ws_00000000-0000-7ac9-b7d9-236a01857edc';
const THREAD_ID = 'th_00000000-0000-730e-88b8-d76794f39a2f';
const LAUNCH_1 = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
const LAUNCH_2 = 'launch_00000000-0000-7f1d-8ec1-f695d6b796c3';
const TURN_1 = 'tu_00000000-0000-7e49-8268-e35715b55d0c';
const TURN_2 = 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4';
const DIGEST = createHash('sha256').update('worker-shim-contract-compat').digest('hex');

const session: WorkerShimSession = { sandboxIncarnationId: 'sandbox-1', connectionGeneration: 1 };
const start: WorkerShimStart = {
  workerId: 'worker-1',
  launchId: LAUNCH_1,
  adapterId: 'codex',
  workSlotRef: 'slot-1',
  resume: null,
};
const input: WorkerShimTurnInput = {
  workerId: start.workerId,
  attemptId: 'attempt-1',
  turnId: TURN_1,
  operationId: 'operation-1',
  payloadDigest: createHash('sha256').update(`input for ${TURN_1}`).digest('hex'),
  inputRef: 'immutable-input',
  routeGrant: 'admitted-grant',
};

const roots = new Set<string>();
const releases: Array<() => void> = [];

afterEach(() => {
  while (releases.length) releases.pop()?.();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

function key({
  workerId,
  operationId,
  payloadDigest,
}: WorkerShimOperationKey): WorkerShimOperationKey {
  return { workerId, operationId, payloadDigest };
}

function desired(
  revision: number,
  overrides: Partial<WorkerShimDesiredSet> = {}
): WorkerShimDesiredSet {
  return {
    session,
    revision,
    workers: [],
    inputs: [],
    steers: [],
    interrupts: [],
    acknowledgedOperations: [],
    ...overrides,
  };
}

const emptyReport: WorkerShimInventory = { session, workers: [], receipts: [], interrupts: [] };
const runningWorker = {
  workerId: start.workerId,
  state: 'running',
  stop: { kind: 'best-effort' },
} as const;
const runningReport: WorkerShimInventory = { ...emptyReport, workers: [runningWorker] };

function receipt(
  kind: WorkerShimReceipt['kind'],
  original: WorkerShimOperationKey,
  disposition: WorkerShimReceipt['disposition']
): WorkerShimReceipt {
  return { kind, key: key(original), disposition };
}

function sessionPackagePath(sandboxRoot: string, launchId: string): string {
  return resolve(sandboxRoot, relative('/openkit', workerSessionInputPaths(launchId).packagePath));
}

function sessionContextPath(sandboxRoot: string, launchId: string): string {
  return resolve(sandboxRoot, relative('/openkit', workerSessionInputPaths(launchId).contextRoot));
}

function writePackage(sandboxRoot: string, launchId: string, turnId: string): void {
  const packageFile = sessionPackagePath(sandboxRoot, launchId);
  mkdirSync(dirname(packageFile), { recursive: true });
  writeFileSync(
    packageFile,
    JSON.stringify({
      capabilities: {
        mode: 'enabled',
        protocol: 'openkit-worker-capability-v1',
        routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
      },
      control: {
        adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
        bindings: {
          capabilities: {
            pathPrefix: '/capabilities/',
            tokenRef: 'runtime://openkit/capability-token',
          },
          inference: { pathPrefix: '/inference/', tokenRef: 'runtime://openkit/inference-token' },
          workerControl: {
            pathPrefix: '/worker-control/',
            tokenRef: 'runtime://openkit/worker-control-token',
          },
        },
        mode: 'sandbox-integration',
      },
      credentials: { declarations: [] },
      extensions: {
        openkit: {
          turnInput: `input for ${turnId}`,
          sessionWorkspace: {
            layout: {
              slots: [
                {
                  kind: 'worktree',
                  access: 'read-write',
                  path: join(sandboxRoot, 'worktrees', launchId),
                },
              ],
            },
          },
        },
      },
      llm: {
        mode: 'gateway',
        preferredLogicalModelId: 'model-a',
        routes: [
          {
            credentialVisibility: 'placeholder',
            endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
            id: 'worker-inference-0',
            model: 'model-a',
            providerInstanceId: 'provider-a',
          },
        ],
      },
      observability: { captureCoverage: { scope: 'server', value: 'off' } },
      runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: sandboxRoot } },
      scope: {
        launchId,
        threadId: THREAD_ID,
        turnId,
        workspaceId: WORKSPACE_ID,
      },
      snapshotId: `package-${turnId}`,
      supply: { mcpServers: [{ id: 'echo' }] },
      workspace: { root: sandboxRoot, inputs: [] },
    })
  );
}

interface RealShimFixture {
  readonly shim: WorkerShim;
  readonly started: string[];
  readonly contacted: string[];
}

function createRealShim(
  incarnation: string,
  authorizedWorkers: readonly WorkerShimStart[] = [start],
  authorizedInputs: readonly WorkerShimTurnInput[] = [input]
): RealShimFixture {
  const root = mkdtempSync(join(tmpdir(), 'openkit-worker-shim-port-'));
  roots.add(root);
  const sandboxRoot = join(root, 'openkit');
  const started: string[] = [];
  const contacted: string[] = [];
  const workerMap = new Map(authorizedWorkers.map((worker) => [worker.workerId, worker]));
  const launchToWorker = new Map(
    authorizedWorkers.map((worker) => [worker.launchId, worker.workerId])
  );
  const inputMap = new Map(authorizedInputs.map((item) => [item.operationId, item]));
  const turnToOperation = new Map(authorizedInputs.map((item) => [item.turnId, item.operationId]));

  for (const worker of authorizedWorkers) {
    writePackage(sandboxRoot, worker.launchId, 'initial');
  }
  for (const item of authorizedInputs) {
    const worker = workerMap.get(item.workerId);
    if (worker) writePackage(sandboxRoot, worker.launchId, item.turnId);
  }

  const adapter: WorkerResidentAdapter = {
    async openSession(openInput) {
      const workerId = launchToWorker.get(openInput.launchId) ?? openInput.launchId;
      started.push(workerId);
      let closed = false;
      const exited = new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return {
        exited,
        childState: () => (closed ? 'absent' : 'running'),
        nativeHandle: async () => ({
          state: 'ready' as const,
          reference: new TextEncoder().encode(`reference-${openInput.launchId}`),
        }),
        async startTurn(turnInput) {
          const opId = turnToOperation.get(turnInput.turnId) ?? turnInput.turnId;
          contacted.push(opId);
          turnInput.onInputAccepted?.();
          let finishTurn!: () => void;
          const settled = new Promise<{
            assistantText: string | null;
            status: 'completed';
            stopReason: 'completed';
          }>((resolve) => {
            finishTurn = () =>
              resolve({ assistantText: 'done', status: 'completed', stopReason: 'completed' });
            releases.push(finishTurn);
          });
          return {
            interrupt: async () => {
              finishTurn();
            },
            settled,
          };
        },
        async close() {
          closed = true;
        },
      };
    },
  };

  const integration = {
    ready: Promise.resolve(),
    registerSessionLoopback() {},
    destroySessionLoopback() {},
    async openCredentialAgentSocket(launchId: string) {
      return join(root, `agent-${launchId}.sock`);
    },
    bindTurnRouteTokens() {},
    clearTurnRouteTokens() {},
    async drainTurn() {
      return 0;
    },
    async close() {},
    async workerControlFetch() {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
      };
    },
  } as unknown as SandboxIntegrationClient;

  const shim = new WorkerShim(
    {
      adapters: { codex: adapter },
      environment: {},
      integration,
      threadRootDirectory: join(root, 'native'),
      rootDirectory: join(root, 'private'),
      sandboxRoot,
    },
    incarnation,
    (workerId) => {
      const worker = workerMap.get(workerId);
      if (!worker) return undefined;
      return {
        worker,
        body: {
          adapterId: worker.adapterId,
          bindingCompatibilityKey: DIGEST,
          capabilityLoopbackCredential: createHash('sha256')
            .update(`cap-${worker.launchId}`)
            .digest('base64url'),
          effectiveSetupGeneration: 1,
          harnessHandleId: `binding-${worker.launchId}`,
          inferenceLoopbackCredential: createHash('sha256')
            .update(`inf-${worker.launchId}`)
            .digest('base64url'),
          launchId: worker.launchId,
          openAllowanceMs: 60_000,
          resume: worker.resume,
          threadId: THREAD_ID,
          workspaceId: WORKSPACE_ID,
        },
      };
    },
    {
      input: (operationId) => {
        const work = inputMap.get(operationId);
        if (!work) return undefined;
        const worker = workerMap.get(work.workerId);
        if (!worker) return undefined;
        return {
          work,
          body: {
            aepRef: sessionPackagePath(sandboxRoot, worker.launchId),
            capabilityToken: createHash('sha256')
              .update(`cap-turn-${work.turnId}`)
              .digest('base64url'),
            contextPackageId: `ctxpkg_${work.turnId}`,
            contextRef: sessionContextPath(sandboxRoot, worker.launchId),
            deadline: '2099-01-01T00:00:00.000Z',
            harnessHandleId: `binding-${worker.launchId}`,
            inferenceToken: createHash('sha256')
              .update(`inf-turn-${work.turnId}`)
              .digest('base64url'),
            launchId: worker.launchId,
            leaseId: `lease-${work.turnId}`,
            packageSnapshotId: `package-${work.turnId}`,
            threadId: THREAD_ID,
            turnId: work.turnId,
            turnSequence: 0,
            workerControlToken: createHash('sha256')
              .update(`ctrl-turn-${work.turnId}`)
              .digest('base64url'),
            workspaceId: WORKSPACE_ID,
          },
        };
      },
      steer: () => undefined,
    }
  );

  return { shim, started, contacted };
}

async function expectPoll(
  fixture: RealShimFixture,
  reply: WorkerShimDesiredSet,
  expected: WorkerShimInventory,
  result: 'applied' | 'stale' = 'applied'
) {
  const exchange = vi.fn(async (_report: WorkerShimInventory) => reply);
  const observed = await fixture.shim.poll(expected.session, exchange);
  expect(exchange.mock.calls).toEqual([[expected]]);
  expect(observed).toBe(result);
}

describe('Worker Shim contract', () => {
  it('starts only after desired state arrives and keeps one start over lost observation and reconnect', async () => {
    const fixture = createRealShim(session.sandboxIncarnationId);
    const run = [{ state: 'run' as const, worker: start }];
    const lostBeforeDelivery = vi.fn(async (_report: WorkerShimInventory) => {
      throw new Error('lost before delivery');
    });
    await expect(fixture.shim.poll(session, lostBeforeDelivery)).rejects.toThrow(
      'lost before delivery'
    );
    expect(lostBeforeDelivery.mock.calls).toEqual([[emptyReport]]);
    expect(fixture.started).toEqual([]);

    await expectPoll(fixture, desired(1, { workers: run }), emptyReport);
    const lostReport = vi.fn(async (_report: WorkerShimInventory) => {
      throw new Error('lost report');
    });
    await expect(fixture.shim.poll(session, lostReport)).rejects.toThrow('lost report');
    expect(lostReport.mock.calls).toEqual([[runningReport]]);
    const successor = { ...session, connectionGeneration: 2 };
    await expectPoll(fixture, desired(1, { session: successor, workers: run }), {
      ...runningReport,
      session: successor,
    });
    await expectPoll(fixture, desired(2, { session: successor }), {
      ...runningReport,
      session: successor,
    });
    const obsolete = vi.fn(async () => desired(100, { workers: run }));
    expect(await fixture.shim.poll(session, obsolete)).toBe('stale');
    expect(obsolete).not.toHaveBeenCalled();
    expect(fixture.started).toEqual([start.workerId]);
  });

  it('discards a delayed old-session reply and a superseded revision before they start work', async () => {
    const fixture = createRealShim(session.sandboxIncarnationId);
    const delayed = Promise.withResolvers<WorkerShimDesiredSet>();
    const oldExchange = vi.fn((_report: WorkerShimInventory) => delayed.promise);
    const oldPoll = fixture.shim.poll(session, oldExchange);
    const successor = { ...session, connectionGeneration: 2 };
    const current = { ...emptyReport, session: successor };
    await expectPoll(fixture, desired(3, { session: successor }), current);
    const workers = [{ state: 'run' as const, worker: start }];
    delayed.resolve(desired(100, { workers }));
    expect(await oldPoll).toBe('stale');
    expect(oldExchange.mock.calls).toEqual([[emptyReport]]);
    await expectPoll(fixture, desired(2, { session: successor, workers }), current, 'stale');
    await expectPoll(
      fixture,
      desired(101, { session: { ...successor, sandboxIncarnationId: 'other' }, workers }),
      current,
      'stale'
    );
    await expectPoll(
      fixture,
      desired(102, { session: { ...successor, connectionGeneration: 1 }, workers }),
      current,
      'stale'
    );
    expect(fixture.started).toEqual([]);
  });

  it('does not apply the predecessor session to a shim in a replacement incarnation', async () => {
    const worker: WorkerShimStart = { ...start, workerId: 'worker-2', launchId: LAUNCH_2 };
    const nextInput: WorkerShimTurnInput = {
      ...input,
      workerId: 'worker-2',
      attemptId: 'attempt-2',
      turnId: TURN_2,
      operationId: 'operation-2',
      payloadDigest: createHash('sha256').update(`input for ${TURN_2}`).digest('hex'),
    };
    const replacement = createRealShim('sandbox-2', [worker], [nextInput]);
    const oldCore = vi.fn(async () => desired(1, { workers: [{ state: 'run', worker: start }] }));
    expect(await replacement.shim.poll(session, oldCore)).toBe('stale');
    expect(oldCore).not.toHaveBeenCalled();
    expect(replacement.started).toEqual([]);
    const next = { ...session, sandboxIncarnationId: 'sandbox-2' };
    await expectPoll(
      replacement,
      desired(1, {
        session: next,
        workers: [{ state: 'run', worker }],
        inputs: [nextInput],
      }),
      { ...emptyReport, session: next }
    );
    await expectPoll(replacement, desired(2, { session: next }), {
      ...emptyReport,
      session: next,
      workers: [{ ...runningWorker, workerId: worker.workerId }],
      receipts: [receipt('input', nextInput, 'accepted')],
    });
    expect(replacement.started).toEqual([worker.workerId]);
    expect(replacement.contacted).toEqual([nextInput.operationId]);
  });

  it('reattaches live children only on matching parent incarnation and advancing generation while refusing stale generation and replacement adoption (A-FLT-42, A-FLT-43)', async () => {
    const parent = createRealShim('sandbox-1');
    const gen1: WorkerShimSession = { sandboxIncarnationId: 'sandbox-1', connectionGeneration: 1 };
    const gen2: WorkerShimSession = { sandboxIncarnationId: 'sandbox-1', connectionGeneration: 2 };

    // Start live child and accept Turn input at generation 1.
    await expectPoll(
      parent,
      desired(1, { session: gen1, workers: [{ state: 'run', worker: start }], inputs: [input] }),
      { ...emptyReport, session: gen1 }
    );

    // Same parent incarnation reconnects at advancing generation 2: live child and unacknowledged receipt survive.
    await expectPoll(parent, desired(1, { session: gen2 }), {
      session: gen2,
      workers: [runningWorker],
      receipts: [receipt('input', input, 'accepted')],
      interrupts: [],
    });

    // Delayed poll carrying the superseded generation 1 is refused without calling exchange.
    const staleGenExchange = vi.fn(async () => desired(2, { session: gen1 }));
    expect(await parent.shim.poll(gen1, staleGenExchange)).toBe('stale');
    expect(staleGenExchange).not.toHaveBeenCalled();

    // A replacement parent process (fresh WorkerShim instance) adopts NO live child of its predecessor and refuses keyed input targeting the predecessor Worker ID.
    const replacementSameName = createRealShim('sandbox-1');
    await expectPoll(replacementSameName, desired(1, { session: gen2 }), {
      ...emptyReport,
      session: gen2,
    });
    expect(await replacementSameName.shim.keyedTurnInput(input)).toBe('refused');
    expect(replacementSameName.started).toEqual([]);
    expect(replacementSameName.contacted).toEqual([]);
  });
});
