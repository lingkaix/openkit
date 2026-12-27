// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  WORKER_OBSERVATION_CHUNK_MAX_BYTES,
  workerSessionInputPaths,
} from '@openkit/worker-protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type SandboxIntegrationClient,
  type WorkerAdapterResult,
  WorkerHarness,
  type WorkerResidentAdapter,
  type WorkerResidentTurnInput,
} from '../../../../packages/worker-shim/src/index.js';
import { listTurnObservations } from '../history/turn-observations.js';
import { workspaceHistory } from '../history/work-history.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  type HarnessAnswer,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { released } from '../test-support/worker-files.js';

/*
 * The Worker software of `packages/worker-shim` with a running Core. The other files use the Worker of
 * the stand-in Host; here the shipped software reads what Core sends and writes every report itself.
 * Only the agent and the container are not real.
 */

const ANSWER = 'The shipped software completed the work.';
const COMPLETED = { assistantText: ANSWER, status: 'completed', stopReason: 'completed' } as const;
const STOPPED = {
  assistantText: '',
  status: 'interrupted',
  stopReason: 'aborted',
  interruptRequested: true,
} as const;

let provider: ModelProvider;
let seed: WorkerSeed;
const roots: string[] = [];

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

type Reach = (path: string, body: string) => Promise<void> | void;

interface Software {
  /** What the agent does with its input; it ends the Turn, or works until the Turn is interrupted. */
  readonly work: (input: WorkerResidentTurnInput) => Promise<WorkerAdapterResult>;
  /** What happens to a report on its way to Core. It gets lost when this fails. */
  readonly beforeCore?: Reach;
  /** What happens to the answer of Core on its way back. */
  readonly afterCore?: Reach;
}

/** Runs the shipped Worker software in the Sandboxes of this Host. */
async function installWorker(host: OutsideHost, { work, beforeCore, afterCore }: Software) {
  const root = await mkdtemp(join(tmpdir(), 'openkit-shipped-worker-'));
  roots.push(root);
  const [sandboxRoot, threadRoot, privateRoot, directory] = [
    'openkit',
    'threads',
    'private',
    'files',
  ].map((name) => join(root, name)) as [string, string, string, string];
  for (const path of [sandboxRoot, threadRoot, privateRoot, directory]) await mkdir(path);

  const integration = {
    baseUrl: 'http://sandbox',
    ready: Promise.resolve(),
    async workerControlFetch(path: string, init: RequestInit) {
      const body = String(init.body);
      const { pathname } = new URL(path, 'http://sandbox');
      await beforeCore?.(pathname, body);
      const headers = Object.fromEntries(new Headers(init.headers));
      const { status, text } = await host.forward(pathname, body, headers);
      await afterCore?.(pathname, body);
      return { ok: status >= 200 && status < 300, status, text: async () => text };
    },
    registerSessionLoopback() {},
    destroySessionLoopback() {},
    openCredentialAgentSocket: async () => join(root, 'unused.sock'),
    async bindTurnRouteTokens() {},
    async clearTurnRouteTokens() {},
    drainTurn: async () => 0,
    async close() {},
  } as unknown as SandboxIntegrationClient;

  const agent: WorkerResidentAdapter = {
    async openSession() {
      let isClosed = false;
      let markExited = () => {};
      const exited = new Promise<void>((resolve) => {
        markExited = resolve;
      });
      return {
        exited,
        childState: () => (isClosed ? 'absent' : 'running'),
        async close() {
          isClosed = true;
          markExited();
        },
        nativeHandle: async () => ({ state: 'pending' }),
        async startTurn(input) {
          let stop = (_: WorkerAdapterResult) => {};
          const stopped = new Promise<WorkerAdapterResult>((resolve) => {
            stop = resolve;
          });
          return {
            settled: Promise.race([work(input), stopped]),
            steer: async ({ inputItemId, inputDigest }) => ({
              ...{ disposition: 'accepted', inputItemId, inputDigest },
            }),
            interrupt: async () => stop(STOPPED),
          };
        },
      };
    },
  };
  const software = new WorkerHarness({
    ...{ adapters: { codex: agent }, environment: {}, integration },
    ...{ rootDirectory: privateRoot, sandboxRoot, threadRootDirectory: threadRoot },
  });

  // The software writes its own reports, so the Worker of the stand-in does nothing.
  host.worker = async () => {};
  host.answer = async (command, standIn) => {
    let { body } = command;
    const { packagePath, contextRoot } = workerSessionInputPaths(String(body.launchId));
    // No container mounts anything here, so what is below /openkit and /workspace is in this directory.
    const here = (path: string) => join(sandboxRoot, path.slice('/openkit/'.length));
    // Core gives the files of a Turn once, before the session opens. The software removes them at the end.
    const isOpening = command.operation === 'session.open';
    for (const { path, bytes } of isOpening ? host.given : []) {
      if (!path.startsWith(`${body.launchId}/`) || bytes.byteLength === 0) continue;
      const file = join(sandboxRoot, 'sessions', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes.toString('utf8').replaceAll('"/workspace', `"${directory}`));
    }
    if (isOpening) {
      await mkdir(here(contextRoot), { recursive: true });
      // The stand-in Host keeps the directory of the work, and reads the changed files from there.
      const kept = standIn();
      if (kept.disposition !== 'succeeded') return kept;
    }
    if (command.operation === 'turn.start') {
      expect(body).toMatchObject({ aepRef: packagePath, contextRef: contextRoot });
      body = { ...body, aepRef: here(packagePath), contextRef: here(contextRoot) };
    }
    const answer = await software.handle({ ...command, body } as never);
    return { disposition: answer.disposition, body: answer.body } as HarnessAnswer;
  };
  host.exported = (path) => readFile(join(threadRoot, path)).catch(() => null);
}

/** Reports one text that the agent wrote, as the adapter of an agent does. */
function observe({ runtimeCapture }: WorkerResidentTurnInput, body: Buffer) {
  const record = {
    observationId: 'obs-0',
    sourceRef: 'source-1',
    sourceSequence: 0,
    observedAt: '2026-12-24T00:00:00.000Z',
    fact: {
      kind: 'assistant',
      runtimeOriginRef: null,
      phase: 'completed',
      messageRef: 'message-0',
      representation: 'snapshot',
    },
    content: {
      state: 'expected',
      mediaType: 'text/plain',
      boundary: 'assistant-message',
      bytes: body.byteLength,
      sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      chunkCount: Math.ceil(body.byteLength / WORKER_OBSERVATION_CHUNK_MAX_BYTES),
    },
  } as const;
  return runtimeCapture!.emit(record, body);
}

it('completes a Task, and Core keeps all of it once, although the software loses the first answer to each report of the work', async () => {
  // A-STO-95, A-FLT-60
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const written = Buffer.from('observed '.repeat(6_000));
  const inputs: string[] = [];
  const lost = new Set<string>();
  await installWorker(host, {
    async work(input) {
      inputs.push(input.turnInput);
      await observe(input, written);
      return COMPLETED;
    },
    afterCore(path, body) {
      // Before its agent runs, the software gives up at the first loss, and nothing has happened yet.
      const isOfTheWork = path.endsWith('/final-status') || body.includes('"observation.');
      if (!isOfTheWork || lost.has(body)) return;
      lost.add(body);
      throw new TypeError('fetch failed');
    },
  });
  const task = await startTask(core, workspaceId, owner, undefined, 'Paint the gate.');
  const turn = await endOfTask(core, host, task, owner);
  expect(turn).toMatchObject({ status: 'completed', error: null });
  const answers = turn.items.filter(({ type }: { type: string }) => type === 'assistant-message');
  expect(answers).toMatchObject([{ text: ANSWER }]);
  expect(inputs).toEqual([
    expect.stringMatching(/\n\nThe request of the person:\nPaint the gate\.$/),
  ]);
  await released(core, seed);
  const types = [...lost].map((body) => JSON.parse(body).record?.event.type ?? 'final');
  expect(types).toEqual([
    'observation.recorded',
    'observation.content.chunk',
    'observation.content.chunk',
    'final',
  ]);

  await core.stop();
  const history = workspaceHistory(core.dataRoot, workspaceId, CORE_CALLER);
  const { observations } = (await listTurnObservations(history, task.turnId))!;
  const parts = observations.filter(({ parent }) => parent === 'worker:obs-0');
  expect(parts.map(({ type }) => type)).toEqual([
    'capture.content',
    'capture.content',
    'capture.published',
  ]);
  const kept = parts.map(({ content }) => Buffer.from(content ?? '', 'base64'));
  expect(Buffer.concat(kept).equals(written)).toBe(true);
});

it('ends a Task as interrupted when a person stops it while a report is on its way', async () => {
  // A-FLT-59
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  let isOnItsWay = false;
  let arrive = () => {};
  const mayArrive = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await installWorker(host, {
    async work(input) {
      await observe(input, Buffer.from('observed'));
      return COMPLETED;
    },
    async beforeCore(_, body) {
      if (!body.includes('"observation.recorded"')) return;
      isOnItsWay = true;
      await mayArrive;
    },
  });
  const task = await startTask(core, workspaceId, owner);
  await eventually('the report', async () => isOnItsWay || undefined, host);
  ok(await core.call('turn.interrupt', { ...task }, owner.session));
  await eventually(
    'the interrupt at the software',
    async () => host.commands.find(({ operation }) => operation === 'turn.interrupt'),
    host
  );
  arrive();
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    ...{ status: 'interrupted', error: { code: 'turn_interrupted' } },
  });
  await released(core, seed);
});
