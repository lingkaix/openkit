// Run from apps/nanocore with this file under src/storage/.
import { mkdtempSync, rmSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { WorkspaceCaptureRecoveryRequired } from '../runtime/workspace-snapshot-chain.js';
import { readAdmittedNanoHostNamed } from '../test-support/admitted-nanohost.js';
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
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb, workspaceDbPath } from './db.js';
import { applyMigrations } from './migrate.js';

async function admitCaptureProof() {
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = DEMO_THREAD_ID;
  const root = mkdtempSync(join(tmpdir(), 'join-capture-close-'));
  const coreDb = openCoreDb(root);
  let stop: (() => Promise<unknown>) | undefined;
  onTestFinished(async () => {
    await stop?.();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'user', id: userId } as const;
  const manifest = createTestAgentSetup({
    agentId: 'agent_original',
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  await admitTestNativeEnvironmentForRoot(coreDb, manifest);
  const store = await createDemoStore({ dataRoot: root, knowledge: [] });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () =>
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
      }),
  });
  stop = () => native.restore();
  const text = 'Check the original capture proof.';
  const requestId = testEntityId('tu', 'capture-review-request').slice(3);
  const { turn } = await createNativeCommandTurn(
    store,
    { requestId, agentId: manifest.id },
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
    queueEntryId: 'capture-review',
    requestedAgentId: manifest.id,
    workspaceId,
    threadId,
    turnId: turn.id,
    text,
    triggerActor: actor,
  });
  const attemptId = testEntityId('attempt', 'capture-review');
  const launchId = testEntityId('launch', 'capture-review');
  const accepted = await native.admitTurn(entry, {
    attemptId,
    candidateLaunchId: launchId,
    launchId,
  });
  await accepted.complete();
  const session = await readAdmittedNanoHostNamed(coreDb, 'nanohost.backend-session', {
    attemptId,
  });
  if (!session?.sandboxBindingRef)
    throw new Error('The admitted Workspace has no Sandbox binding.');
  const anchors = await readAdmittedNanoHostNamed(coreDb, 'nanohost.capture-anchor-ids', {
    sandboxBindingRef: session.sandboxBindingRef,
  });
  expect(anchors.some((row) => row.attemptId === attemptId)).toBe(true);
  const binding = session.sandboxBindingRef;
  const backend = native.executor.executionBackend as unknown as {
    assertWorkspaceCaptureSettled(
      binding: string,
      mode: 'settle',
      boundary: 'release'
    ): Promise<Set<string>>;
  };
  const check = () => backend.assertWorkspaceCaptureSettled(binding, 'settle', 'release');
  const before = await check();
  expect(before.has(attemptId)).toBe(false);
  return {
    before,
    check,
    workspaceDatabase: `workspace:${workspaceDbPath(root, workspaceId)}`,
    workspaceId,
  };
}

/** Holds the capture-directory lookup inside the proof, after its first retained read. */
function holdWorkspaceCaptureLookup() {
  let releaseLookup: (() => void) | undefined;
  let captureLookupArmed = true;
  let lookupHeld = false;
  const lookupEntered = Promise.withResolvers<void>();
  const originalLstat = fsp.lstat.bind(fsp);
  const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
    const target = String(args[0]);
    if (captureLookupArmed && target.includes('workspace-capture')) {
      captureLookupArmed = false;
      lookupHeld = true;
      lookupEntered.resolve();
      try {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
      } finally {
        lookupHeld = false;
      }
    }
    return originalLstat(...(args as Parameters<typeof originalLstat>));
  });
  syncBuiltinESMExports();
  return {
    lookupEntered,
    held: () => lookupHeld,
    release: () => releaseLookup?.(),
    restore: () => {
      releaseLookup?.();
      lstatSpy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

it('an in-flight Workspace close refuses a capture proof admitted during its file lookup', async () => {
  const { before, check, workspaceDatabase, workspaceId } = await admitCaptureProof();
  const lookup = holdWorkspaceCaptureLookup();
  // Workspace close skips the worker queue. A paused journal keeps that close in
  // its drain so the lookup is released while close() is still unsettled.
  const retainedDuringHold = Promise.withResolvers<string>();
  let countRetainedReads = false;
  const stopObserving = getCoreWriteTestSeams().observeCoreSnapshot((read) => {
    if (countRetainedReads && read.queryName.startsWith('core.retained-capture-'))
      retainedDuringHold.resolve(read.queryName);
  });
  let pause: ReturnType<ReturnType<typeof getCoreWriteTestSeams>['pauseWorkerAt']> | undefined;
  let heldWrite: Promise<unknown> | undefined;
  try {
    const during = check();
    await lookup.lookupEntered.promise;
    const client = getControlStoreWorkerClient();
    pause = getCoreWriteTestSeams().pauseWorkerAt('before-dequeue', {
      operation: 'journal',
      databaseKey: workspaceDatabase,
    });
    heldWrite = client
      .journal(workspaceDatabase, {
        kind: 'aep-snapshot-read-named',
        workspaceId,
        launchId: 'held-close',
        snapshotId: 'held-close',
      })
      .then(
        () => undefined,
        () => undefined
      );
    let writeHeld = false;
    void pause.reached.then(() => {
      writeHeld = true;
    });
    await vi.waitFor(() => expect(writeHeld).toBe(true), { interval: 10, timeout: 10_000 });
    expect(lookup.held()).toBe(true);
    let closeSettled = false;
    const closing = client.close(workspaceDatabase);
    void closing.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      }
    );
    countRetainedReads = true;
    lookup.release();
    const overlap = await Promise.race([
      retainedDuringHold.promise.then(() => ({ kind: 'read' as const })),
      closing.then(
        () => ({ kind: 'closed' as const }),
        () => ({ kind: 'closed' as const })
      ),
      during.then(
        () => ({ kind: 'proof' as const }),
        () => ({ kind: 'rejected' as const })
      ),
    ]);
    if (overlap.kind === 'closed')
      throw new Error('Workspace close finished before the retained-capture read.');
    expect(closeSettled).toBe(false);
    pause.release();
    const [proof, close] = await Promise.allSettled([during, closing]);
    await heldWrite;
    expect(close.status).toBe('fulfilled');
    expect(proof.status).toBe('rejected');
    if (proof.status !== 'rejected') return;
    const reason = proof.reason;
    expect(reason).toBeInstanceOf(WorkspaceCaptureRecoveryRequired);
    expect(reason).toMatchObject({
      message: 'Original Workspace capture proof is unavailable; recovery is required.',
    });
    expect(reason.cause).toBeInstanceOf(Error);
    expect((reason.cause as Error).message).toBe(
      'Original Workspace capture authority is unavailable.'
    );
    expect(await check()).toEqual(before);
  } finally {
    lookup.restore();
    stopObserving();
    pause?.release();
    await heldWrite?.catch(() => undefined);
  }
}, 60_000);

it('a Workspace close that finishes during the capture lookup still returns the original proof', async () => {
  const { before, check, workspaceDatabase } = await admitCaptureProof();
  const lookup = holdWorkspaceCaptureLookup();
  try {
    const during = check();
    await lookup.lookupEntered.promise;
    expect(lookup.held()).toBe(true);
    const closing = getControlStoreWorkerClient().close(workspaceDatabase);
    await closing;
    expect(lookup.held()).toBe(true);
    lookup.release();
    expect(await during).toEqual(before);
  } finally {
    lookup.restore();
  }
}, 60_000);
