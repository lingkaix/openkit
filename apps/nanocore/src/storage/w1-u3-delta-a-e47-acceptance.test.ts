import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openWorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { ControlWorkspaceCaptureSchema } from './workspace-capture-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const f = journal(h, h.readiness.connectionId);
  return { h, client, f };
}

async function captureFixture() {
  const { h, client } = await setup();
  const dataRoot = h.core.dataRoot;
  const identity = {
    workspaceId: 'ws_00000000-0000-72e6-b64c-541357b6c42e',
    storageRef: 'wst_01890f3e-0000-7000-8000-000000000001',
    scopeDigest: `sha256:${'1'.repeat(64)}`,
    attachmentGeneration: 1,
    sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
    workSlot: 'slot',
    collectionId: 'baseline',
    launchId: 'launch_01890f3e-0000-7000-8000-000000000001',
    threadId: 'th_01890f3e-0000-7000-8000-000000000001',
    turnId: 'tu_01890f3e-0000-7000-8000-000000000001',
    packageSnapshotId: 'package',
  };
  const workspace = openWorkspaceDb(dataRoot, identity.workspaceId);
  applyScopedMigrations(workspace);
  workspace.sqlite.close();
  const scope = nativeProductScope(dataRoot, {
    kind: 'workspace',
    workspaceId: identity.workspaceId,
  });
  const database = `workspace:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const { workspaceId, threadId, turnId, launchId, packageSnapshotId, sandboxId } = identity;
  const claim = ControlWorkspaceCaptureSchema.parse({
    action: 'claim',
    identity,
    anchor: {
      workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId,
      attemptId: 'claim',
      backendKind: 'nanohost',
      backendSessionId: sandboxId,
      sandboxBindingRef: 'original',
      state: 'materialized',
    },
  });
  return { h, client, identity, database, claim };
}

// A real Workspace claim holds Core until the worker responds. Both inspections
// have stable answers on this fresh store, which has no original placement.
async function duringCapture<T>(
  fixture: Awaited<ReturnType<typeof captureFixture>>,
  read: () => Promise<T>,
  check?: () => void
) {
  const { client, database, claim } = fixture;
  const pause = arm((s) =>
    s.pauseWorkerAt('before-dequeue', { operation: 'workspace-capture', databaseKey: database })
  );
  const capture = observe(client.workspaceCapture(database, claim));
  try {
    await within(pause.reached, 5000);
    const observed = observe(read());
    const early = await Promise.race([observed, delay(500, 'pending' as const)]);
    check?.();
    pause.release();
    await capture;
    return { early, after: await within(observed, 5000) };
  } finally {
    pause.release();
    pause.disarm();
    await capture;
  }
}

it('UA20 retirement inspection waits for an in-flight Workspace capture before reporting no placement', async () => {
  const fixture = await captureFixture();
  const { h, identity } = fixture;
  const request = {
    workspaceId: identity.workspaceId,
    incarnationId: identity.sandboxId,
    targetId,
    originPhysicalEpoch: h.readiness.physicalEpoch,
    timestamp: new Date().toISOString(),
  };
  const inspect = () => h.storage.owner.admitRetirementInspection(request);
  expect(await inspect()).toBeNull();
  const reply = await duringCapture(fixture, inspect);
  expect(reply).toEqual({ early: 'pending', after: { ok: true, value: null } });
}, 20000);

it('UA21 final intake waits for Core and returns the same worker decision as an uncontended inspection', async () => {
  const fixture = await captureFixture();
  const { h, identity } = fixture;
  const { workspaceId, threadId, turnId, launchId, packageSnapshotId } = identity;
  const at = new Date().toISOString();
  const inspect = () =>
    h.storage.owner.workerControlFinalStatus({
      lineage: { workspaceId, threadId, turnId, launchId, packageSnapshotId, requestId: null },
      sandboxBindingRef: 'original',
      tokenHash: 'a'.repeat(64),
      payload: {
        terminalData: { status: 'cancelled', stopReason: 'aborted', evidenceManifestDigests: {} },
        sequence: 1,
        acceptedAt: at,
        eventAcceptedAt: at,
      },
    });
  const baseline = await observe(inspect());
  expect(baseline).toMatchObject({
    ok: false,
    error: { code: 'precondition', domain: { operation: 'worker-control-final-status' } },
  });
  const reads = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    reads.mockRestore();
  });
  let beforeRelease = 0;
  const reply = await duringCapture(fixture, inspect, () => {
    beforeRelease = reads.mock.calls.filter(([frame]) => {
      const message = frame as { kind?: string; request?: { queryName?: string } };
      return (
        message?.kind === 'read-snapshot' &&
        message.request?.queryName === 'core.worker-control-final-inspect'
      );
    }).length;
  });
  expect({ beforeRelease, ...reply }).toMatchObject({
    beforeRelease: 0,
    early: 'pending',
    after: {
      ok: false,
      error: { code: 'precondition', domain: { operation: 'worker-control-final-status' } },
    },
  });
}, 20000);

it('UA22 mapping a thrown input error cannot execute a nested cause code accessor', async () => {
  const { client, f } = await setup();
  const { input, options } = f.admission('classified-error');
  let calls = 0;
  const failure = Object.defineProperty(new Error('input unavailable'), 'code', {
    get() {
      calls++;
      return 'input-unavailable';
    },
  });
  const payload = {
    ...input,
    get mutation(): typeof input.mutation {
      throw failure;
    },
  };
  await observe(client.coreJournalClassified(f.database, payload, options));
  expect(calls).toBe(0);
});
