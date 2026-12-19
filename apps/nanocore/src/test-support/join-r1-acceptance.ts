import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as harness from '../runtime/nanohost-harness.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openWorkspaceReadDb } from '../storage/db.js';
import { readParticipantRunReservation } from '../storage/sandbox-turn-admission-reads.js';
import { readOriginalTurnRun } from '../storage/turn-launch-records.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import { readTestEvidence, reopenAdmittedTestNanoHost } from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { ensureLocalUser } from './local-user.js';
import { admitTestNativeEnvironmentForRoot } from './native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from './native-task-admission.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb } from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

// T1 must compare one frozen session decision. Only the peer, the timing of delivery
// and damage to already-committed evidence are controlled; each launch uses the scheduler.
type Pause = 'T1' | 'publish';
export const digest = 'a'.repeat(64);
export const workspaceId = DEMO_WORKSPACE_ID;
export const threadId = DEMO_THREAD_ID;
/** Set up the stock Native task peer, scheduler and JOIN observers. */
export async function createJoinFixture() {
  const root = mkdtempSync(join(tmpdir(), 'join-session-plan-'));
  const coreDb = createTestCoreDb(root);
  let stop: (() => Promise<unknown>) | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await stop?.();
    vi.restoreAllMocks();
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  };
  onTestFinished(close);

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
  let activeManifest = manifestV1;
  const snapshotConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      dataRoot: root,
      agentManifests: [activeManifest],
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
  let afterPublish: (() => Promise<void>) | undefined;
  let pause: ((point: Pause) => void | Promise<void>) | undefined;
  const queue = harness.queueNanoHostHarnessOperation;
  // Install before the stock peer subscribes. Pass through both the Native writer and the peer.
  vi.spyOn(harness, 'queueNanoHostHarnessOperation').mockImplementation(async (...args) => {
    const phase = args[1].runAdmission?.phase;
    if (phase === 'publish') await pause?.('publish');
    const sequence = await queue(...args);
    if (phase === 'reserve') await pause?.('T1');
    if (phase === 'publish' && afterPublish) {
      const act = afterPublish;
      afterPublish = undefined;
      await act();
    }
    return sequence;
  });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: snapshotConfig,
  });
  stop = () => native.restore();
  const wires: Array<{
    operation: string;
    launchId: unknown;
    resume: unknown;
  }> = [];
  const receive = native.runtime.acceptNanoHostHarnessCommand;
  vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand').mockImplementation(async (request) => {
    const actual = await receive(request);
    if (actual)
      wires.push({
        operation: actual.operation,
        launchId: actual.body.launchId,
        resume: actual.body.resume,
      });
    return actual;
  });
  const read = <T>(fn: (db: ReturnType<typeof openWorkspaceReadDb>) => T) => {
    const db = openWorkspaceReadDb(root, workspaceId);
    try {
      return fn(db);
    } finally {
      closeTestCoreDb(db);
    }
  };
  const proof = () => read((db) => readThreadResumeProof(db, workspaceId, threadId));
  const nativeRun = (attemptId: string) =>
    readTestEvidence(coreDb, (db) => readParticipantRunReservation(db, attemptId));
  const publish = async (label: string, agentId = activeManifest.id, threadId = DEMO_THREAD_ID) => {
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
  const history = (r: Run) =>
    read(({ sqlite }) =>
      readOriginalTurnRun(sqlite, workspaceId, r.entry.threadId, r.entry.turnId, r.attemptId)
    );
  const start = async (r: Run, expectedLaunch = r.launchId) => {
    const accepted = await native.admitTurn(r.entry, {
      attemptId: r.attemptId,
      candidateLaunchId: r.launchId,
      launchId: expectedLaunch,
    });
    await accepted.complete();
    return history(r);
  };
  const first = async () => {
    const r = await publish('first');
    const h = await start(r);
    expect(proof()).toMatchObject({
      runId: r.attemptId,
      launchId: r.launchId,
      nativeHandleDigest: digest,
    });
    wires.length = 0;
    return { r, h };
  };

  return {
    root,
    close,
    coreDb,
    store,
    native,
    newPeer: () =>
      createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig: snapshotConfig }),
    publish,
    history,
    start,
    first,
    wires,
    proof,
    nativeRun,
    read,
    originalImage() {
      activeManifest = manifestV1;
    },
    changeImage() {
      activeManifest = manifestV2;
    },
    queued(fn: typeof afterPublish) {
      afterPublish = fn;
    },
    at(fn: typeof pause) {
      pause = fn;
    },
    async restart() {
      await stop?.();
      stop = undefined;
      await shutdownControlStoreWorkerClient();
      await reopenAdmittedTestNanoHost(coreDb);
    },
  };
}
