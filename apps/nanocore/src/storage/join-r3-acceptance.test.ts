/**
 * JOIN R3: SUP-JOIN-R3-1213 and ENG-HOST-OFF-LOOP-1212. Follow the stock Native peer and image-switch
 * path from join-session-plan.test.ts. No simulated scheduler, writer or decision.
 * Pass-through seams: queueNanoHostHarnessOperation (publish entry),
 * acceptNanoHostHarnessCommand (actual resume), ControlStoreWorkerClient.journal
 * (AEP dispatch to Promise return), and public node:fs exports in the admission
 * isolate. Include ESM bindings via syncBuiltinESMExports. Never patch a Worker.
 * Case 3 uses the live client's get/setFileStorageAdmission and the real
 * aep-snapshot-record journal result plus the canonical file on disk.
 */
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as harness from '../runtime/nanohost-harness.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileAdmissionError, FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import baseline from './join-r3-main-sync-baseline.json' with { type: 'json' };
import { applyMigrations } from './migrate.js';
import { launchesRootAtDatabasePath } from './workspace-file-records.js';

const workspaceId = DEMO_WORKSPACE_ID;
const threadId = DEMO_THREAD_ID;

// Prepare both the original run and the next queued command outside the window.
// Installation returns a synchronous stop hook, also used on failed admission.
async function resumedJoin(install: () => () => void) {
  const root = mkdtempSync(join(tmpdir(), 'join-r2-'));
  const coreDb = openCoreDb(root);
  let stop: (() => Promise<unknown>) | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await stop?.();
    vi.restoreAllMocks();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  };
  onTestFinished(close);

  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'user', id: userId } as const;
  const manifest = (agentId: string, image: string) =>
    createTestAgentSetup({
      agentId,
      imageRef: `sha256:${image.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
  const manifestV1 = manifest('agent_original', 'a');
  const manifestV2 = manifest('agent_original', 'b');
  for (const entry of [manifestV1, manifestV2])
    await admitTestNativeEnvironmentForRoot(coreDb, entry);
  const store = await createDemoStore({ dataRoot: root, knowledge: [] });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  // Config loading is fixture setup. Supply an in-memory snapshot for each image,
  // rather than making the test's config callback reopen files during admission.
  const snapshotConfig = (manifest: typeof manifestV1) =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      dataRoot: root,
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'JOIN test',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });

  let stopWindow: (() => void) | undefined;
  let published = false;
  const queue = harness.queueNanoHostHarnessOperation;
  vi.spyOn(harness, 'queueNanoHostHarnessOperation').mockImplementation((...args) => {
    if (stopWindow && args[1].runAdmission?.phase === 'publish') {
      stopWindow();
      stopWindow = undefined;
      published = true;
    }
    return queue(...args);
  });
  let config = snapshotConfig(manifestV1);
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => config,
  });
  stop = () => native.restore();

  const publish = async (label: string) => {
    const agentId = manifestV1.id;
    const text = `Ordinary ${label} Turn in the same Thread.`;
    const requestId = testEntityId('tu', `plan-${label}-request`).slice(3);
    const { turn } = await createNativeCommandTurn(
      store,
      { requestId, agentId },
      workspaceId,
      threadId,
      text,
      actor,
      undefined,
      { status: 'pending', executorKind: 'worker' }
    );
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      requestId,
      queueEntryId: `plan-${label}`,
      requestedAgentId: agentId,
      workspaceId,
      threadId,
      turnId: turn.id,
      text,
      triggerActor: actor,
    });
    return {
      entry,
      attemptId: testEntityId('attempt', `plan-${label}`),
      launchId: testEntityId('launch', `plan-${label}`),
    };
  };
  type Run = Awaited<ReturnType<typeof publish>>;

  const start = ({ entry, attemptId, launchId }: Run) =>
    native.admitTurn(entry, { attemptId, launchId, candidateLaunchId: launchId });
  const first = await publish('first');
  await (await start(first)).complete();
  config = snapshotConfig(manifestV2);
  const next = await publish('resumed');
  const receive = native.runtime.acceptNanoHostHarnessCommand;
  const opens: unknown[] = [];
  vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand').mockImplementation(async (request) => {
    const command = await receive(request);
    if (command?.operation === 'session.open')
      opens.push({ launchId: command.body.launchId, resume: command.body.resume });
    return command;
  });
  try {
    stopWindow = install();
    await (await start(next)).complete();
  } finally {
    stopWindow?.();
  }
  expect(published, 'Real JOIN must reach the publish boundary').toBe(true);
  expect(opens).toMatchObject([
    { launchId: next.launchId, resume: { locator: first.launchId, digest: 'a'.repeat(64) } },
  ]);
  await close();
}

type Dispatch = { kind: string; delay: number; hits: number; wallMs: number };

// Time only the synchronous part of journal(), not the Worker reply or SQLite queue.
async function measureDispatch(delay: number) {
  const timings: Dispatch[] = [];
  const gate = new Int32Array(new SharedArrayBuffer(4));
  await resumedJoin(() => {
    let current: Dispatch | undefined;
    const exists = fs.existsSync;
    const slow = vi.spyOn(fs, 'existsSync').mockImplementation((path) => {
      if (current) {
        current.hits++;
        if (delay) Atomics.wait(gate, 0, 0, delay);
      }
      return exists(path);
    });
    syncBuiltinESMExports();
    const client = getControlStoreWorkerClient();
    const journal = client.journal.bind(client);
    const tap = vi.spyOn(client, 'journal').mockImplementation((...args) => {
      const kind = args[1].kind;
      if (!kind.startsWith('aep-snapshot-')) return journal(...args);
      const interval = { kind, delay, hits: 0, wallMs: 0 };
      const previous = current;
      current = interval;
      const begin = performance.now();
      try {
        return journal(...args);
      } finally {
        interval.wallMs = performance.now() - begin;
        current = previous;
        timings.push(interval);
      }
    });
    return () => {
      tap.mockRestore();
      slow.mockRestore();
      syncBuiltinESMExports();
    };
  });
  return timings;
}

it('R2 pair: AEP journal dispatch stays within 20 ms even with a 45 ms existsSync delay', async () => {
  const control = await measureDispatch(0);
  const delayed = await measureDispatch(45);
  console.info('R2 dispatch', JSON.stringify({ control, delayed }));
  expect(control.length, 'The control must exercise the AEP journal seam').toBeGreaterThan(0);
  expect(delayed.length, 'The delay must be armed on real AEP requests').toBeGreaterThan(0);
  // With fewer than 100 requests the nearest-rank p99 is the maximum.
  const elapsed = delayed.map((t) => t.wallMs).sort((a, b) => a - b);
  expect(
    elapsed[Math.ceil(elapsed.length * 0.99) - 1]!,
    'Synchronous dispatch p99 (ms)'
  ).toBeLessThanOrEqual(20);
}, 60000);

type Observation = { api: string; trace: Error };

// Defer stack formatting until the hooks are gone. Formatting can itself use fs.
// Preserve callable properties such as realpathSync.native, and restore exactly.
function observeSyncFs(observations: Observation[]) {
  const undo: Array<() => void> = [];
  const oldLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const restore = () => {
    for (const revert of undo.reverse()) revert();
    syncBuiltinESMExports();
    Error.stackTraceLimit = oldLimit;
  };
  function wrap(target: object, name: string, api: string) {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (!descriptor || typeof descriptor.value !== 'function') return;
    const original = descriptor.value;
    // Exclude the instrumentation itself from the trace: the first stack frame is
    // then the true caller of the fs API, so attribution by origin is exact.
    const trap = (fn: (...args: unknown[]) => unknown, receiver: unknown, args: unknown[]) => {
      const trace = new Error();
      Error.captureStackTrace(trace, trap);
      observations.push({ api, trace });
      return Reflect.apply(fn, receiver, args);
    };
    const proxy = new Proxy(original, { apply: trap });
    Object.defineProperty(target, name, { ...descriptor, value: proxy });
    undo.push(() => Object.defineProperty(target, name, descriptor));
    if (typeof original.native === 'function') wrap(original, 'native', `${api}.native`);
  }
  try {
    for (const name of Object.getOwnPropertyNames(fs)) {
      if (name.endsWith('Sync')) wrap(fs, name, name);
    }
    syncBuiltinESMExports();
    return restore;
  } catch (error) {
    restore();
    throw error;
  }
}

function productStack(trace: Error) {
  // Attribute by origin: the innermost NanoCore frame decides. A synchronous call
  // that originates in test support is not a product call, so the observation is
  // dropped instead of charging the outer product caller. Keep the remaining
  // product frames, including indirect calls through dependencies, for diagnosis.
  // No API or product caller exemptions.
  const testFrame =
    /(?:^|\/)(?:test-support|__tests__|__mocks__)\/|\.(?:test|spec)\.[cm]?[jt]sx?[:?]/;
  const prefix = 'apps/nanocore/src/';
  const appFrames = (trace.stack ?? '').split('\n').flatMap((line) => {
    const normalized = line.replaceAll('\\', '/');
    const index = normalized.indexOf(prefix);
    if (index < 0) return [];
    return [normalized.slice(index + prefix.length).replace(/\)$/, '')];
  });
  if (appFrames.length === 0 || testFrame.test(appFrames[0]!)) return [];
  return appFrames.flatMap((path) => (testFrame.test(path) ? [] : [prefix + path]));
}

// A decrease at one site cannot pay for an increase elsewhere. The baseline
// comes from af061dca2 except for the two pinned file-admission.ts limits
// measured on 204eb889d. Line shifts and downstream frames are diagnostic only.
it('R2 class guard: no new or increased synchronous fs API and NanoCore caller file pairs during resumed JOIN', async () => {
  const observations: Observation[] = [];
  await resumedJoin(() => observeSyncFs(observations));
  const counts: Record<string, number> = {};
  const stacks = new Map<string, Map<string, number>>();
  let total = 0;
  for (const { api, trace } of observations) {
    const frames = productStack(trace);
    const first = frames[0];
    if (!first) continue;
    const key = `${api}|${first.replace(/:\d+(?::\d+)?$/, '')}`;
    counts[key] = (counts[key] ?? 0) + 1;
    total++;
    const stack = frames.map((frame) => `  at ${frame}`).join('\n');
    const paths = stacks.get(key) ?? new Map<string, number>();
    paths.set(stack, (paths.get(stack) ?? 0) + 1);
    stacks.set(key, paths);
  }
  const limits: Readonly<Record<string, number>> = baseline.counts;
  const increases = Object.entries(counts).flatMap(([key, actual]) => {
    const allowed = limits[key] ?? 0;
    return actual > allowed ? [{ key, allowed, actual, increase: actual - allowed }] : [];
  });
  console.info(
    'R2 Main sync calls',
    JSON.stringify({ total, counts, baseline: baseline.revision, increases })
  );
  for (const { key, allowed, actual } of increases) {
    console.error(`R2 over budget: ${key} (${allowed} -> ${actual})`);
    for (const [stack, count] of stacks.get(key) ?? [])
      console.error(`${count} x ${key}\n${stack}`);
  }
  expect(increases, 'No new or increased Main sync API + first product file counts').toEqual([]);
}, 60000);

// Use the existing capacity source seam (database-owner-capacity.test.ts).
// A separate injected device pool keeps the refusal local to this fixture.
// Both arms have 64 MiB free; only the ordinary reserve changes.
async function snapshotPublication(refusing: boolean) {
  let observed: { policyRefused: boolean; confirmed: boolean; file: boolean } | undefined;
  let joined = false;
  let attempts = 0;
  let rejection: unknown;
  try {
    await resumedJoin(() => {
      const client = getControlStoreWorkerClient();
      const journal = client.journal.bind(client);
      const tap = vi.spyOn(client, 'journal').mockImplementation(async (...args) => {
        const [database, input] = args;
        if (input.kind !== 'aep-snapshot-record') return journal(...args);
        attempts++;
        if (typeof database === 'string') throw new Error('Missing snapshot Data Root.');
        const root = database.dataRoot;
        const dbPath = workspaceDbPath(root, input.workspaceId);
        const previous = client.getFileStorageAdmission(root);
        if (!previous) throw new Error('Missing initial Data Root file policy.');
        const { scope, snapshotId } = input.environmentPackage;
        const path = join(
          launchesRootAtDatabasePath(dbPath),
          scope.launchId,
          'aep-snapshots',
          `${snapshotId}.json`
        );
        const exists = () => fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined;
        if (exists()) throw new Error('An existing file cannot prove new snapshot publication.');
        const mib = 1024n * 1024n;
        const policy = new FileStorageAdmission(
          root,
          () => (refusing ? 128n * mib : 0n),
          () => 64n * mib
        );
        client.setFileStorageAdmission(root, policy);
        try {
          // Establish that the configured owner permits or refuses one ordinary
          // staging byte before asking the real writer to publish this package.
          let policyRefused = false;
          try {
            policy
              .forPath(dbPath)
              .reserve(
                {
                  stagingBytes: 1n,
                  extractionBytes: 0n,
                  derivativeBytes: 0n,
                  publicationBytes: 0n,
                },
                'ordinary'
              )
              .release();
          } catch (error) {
            if (
              !(error instanceof FileAdmissionError) ||
              error.code !== 'storage_capacity_unavailable'
            )
              throw error;
            policyRefused = true;
          }
          let confirmed = false;
          try {
            const reply = await journal(...args);
            confirmed = true;
            expect(JSON.parse(reply).snapshotId).toBe(snapshotId);
            return reply;
          } catch (error) {
            rejection = error;
            throw error;
          } finally {
            observed = { policyRefused, confirmed, file: exists() };
          }
        } finally {
          client.setFileStorageAdmission(root, previous);
        }
      });
      return () => tap.mockRestore();
    });
    joined = true;
  } catch (error) {
    // Only a rejected publication in the refusal arm is an expected failure.
    if (!refusing || !observed) throw error;
  }
  expect(attempts).toBe(1);
  if (refusing && !observed?.confirmed)
    expect(rejection).toMatchObject({ code: 'no-space', commit: 'not-committed' });
  return { joined, ...observed };
}

it('R3 capacity: a refused second AEP publication leaves no confirmation and no new file', async () => {
  const normal = await snapshotPublication(false);
  expect(normal).toEqual({ policyRefused: false, confirmed: true, file: true, joined: true });
  const refused = await snapshotPublication(true);
  console.info('R3 capacity', JSON.stringify({ normal, refused }));
  expect(refused).toEqual({ policyRefused: true, confirmed: false, file: false, joined: false });
}, 60000);
