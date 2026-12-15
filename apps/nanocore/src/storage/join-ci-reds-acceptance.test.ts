// Run from apps/nanocore with this file under src/storage/.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import { readAdmittedTestNanoHostSettled } from '../test-support/admitted-nanohost.js';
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
import { openCoreDb, workspaceDbPath } from './db.js';
import { applyMigrations } from './migrate.js';

it('an admitted capture proof survives the normal Workspace reader drain during its file lookup', async () => {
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
  const binding = await readAdmittedTestNanoHostSettled(coreDb, (sqlite) => {
    const session = getWorkerBackendSession({ sqlite }, attemptId);
    if (!session?.sandboxBindingRef)
      throw new Error('The admitted Workspace has no Sandbox binding.');
    const anchors = readNanoHostWorkspaceCaptureAnchors({ sqlite }, session.sandboxBindingRef);
    expect(anchors.some((row) => row.attemptId === attemptId)).toBe(true);
    return session.sandboxBindingRef;
  });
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
  // The admitted read reaches the first asynchronous lstat before check() returns.
  const during = check();
  const closing = getControlStoreWorkerClient().close(
    `workspace:${workspaceDbPath(root, workspaceId)}`
  );
  const [proof, close] = await Promise.allSettled([during, closing]);
  expect(close.status).toBe('fulfilled');
  if (proof.status === 'rejected') throw proof.reason;
  expect(proof.value).toEqual(before);
}, 60_000);
