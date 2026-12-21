import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempt-records.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';

// RC3 B9: recovery of an idle bridge.close after a lost reply must use the live closure verdict.
// The Host side is the Sync body; Core is the real exchange over real admitted NanoHost storage.
const EPOCH = 'hepoch_01950000-0000-7000-8000-0000000000b9';
const STORE = 'b9'.repeat(32);
const DIGEST = `sha256:${'a'.repeat(64)}`;
const RUNNING_FACTS = {
  state: 'open',
  createState: 'created',
  outcomeDigest: DIGEST,
  receiptPhysicalEpoch: EPOCH,
  bridgeOpen: true,
  accepted: true,
  integrationReady: true,
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function openCore() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-rc3-b9-'));
  roots.push(root);
  const coreDb = createTestCoreDb(root);
  const { deploymentId } = readDataRootLayoutMarker(root);
  const storage = (await openAdmittedTestNanoHost(coreDb)).value;
  const observedAt = '2026-12-16T00:00:00.000Z';
  const allocated = await transitionAdmittedNanoHostRuntimeTarget(storage, {
    kind: 'allocate',
    targetId: 'host-b9',
    identityId: 'host-b9',
    deploymentId,
    observedAt,
  });
  if (allocated.state !== 'ready' || !allocated.value) throw new Error('Host allocation failed.');
  const connectionGeneration = allocated.value.connectionGeneration;
  const ready = await transitionAdmittedNanoHostRuntimeTarget(storage, {
    kind: 'ready',
    targetId: 'host-b9',
    identityId: 'host-b9',
    deploymentId,
    connectionGeneration,
    slotCount: 1,
    freshEmpty: true,
    predecessorFenced: true,
    ready: true,
    hostSequence: connectionGeneration,
    liveSandboxes: [],
    liveMounts: [],
    physicalEpoch: EPOCH,
    receiptStoreId: STORE,
    observedAt,
  });
  if (ready.state !== 'ready') throw new Error('Host readiness failed.');
  const readiness = {
    targetId: 'host-b9',
    identityId: 'host-b9',
    deploymentId,
    connectionGeneration,
    physicalEpoch: EPOCH,
    receiptStoreId: STORE,
    nativeStorage: storage,
    connectionId: randomUUID(),
  };
  const { nativeStorage: _storage, ...binding } = readiness;
  storage.publicationBarrier!.registerActiveConnection(binding);
  return { coreDb, storage, readiness };
}

type Core = Awaited<ReturnType<typeof openCore>>;

/** One Core exchange process over the shared durable storage. A second call models a reopen. */
function openExchange({ coreDb, storage, readiness }: Core, physicalConnection: object) {
  return createNanoHostObjectExchange({
    requireExchangeReadiness: (conn) => {
      if (conn !== physicalConnection) throw new Error('Wrong Host connection.');
      return readiness;
    },
    readCurrentReadiness: () => readiness,
    readFallbackTargetId: () => readiness.targetId,
    readNativeStorage: () => storage,
    readCoreDb: () => coreDb,
    onHealthySync: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
    settleSandboxCreateReceipt: async () => {},
    createNotEnqueuedError: (_op, _id, message) => new Error(message),
  });
}

function sync(core: Core, seq: number, appliedRevision: number, objects: HostObjectStatus[]) {
  return new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      session: {
        physicalEpoch: EPOCH,
        connectionGeneration: core.readiness.connectionGeneration,
        receiptStoreId: STORE,
      },
      seq,
      appliedRevision,
      health: { status: 'healthy', ownerReviewLagMs: 0 },
      objects,
    })
  );
}

async function readDesired(core: Core, incarnationId: string) {
  const observed = await core.storage.v2!.readCoreSnapshot(
    'nanohost.desired-object',
    { targetId: core.readiness.targetId, objectKey: incarnationId },
    deadlineFromTimeoutMs(10_000)
  );
  if (observed.state !== 'value') throw new Error(`Desired object read: ${observed.state}.`);
  return observed.value;
}

/** Opens the scheduler attempt that a Sandbox Run admission resolves in core.sqlite. */
async function openAttempt(core: Core) {
  const store = createTestStore({ dataRoot: core.coreDb.dataRoot });
  const ownerUserId = ensureLocalUser(core.coreDb);
  const { id: workspaceId } = await store.createWorkspace('RC3 B9');
  recordWorkspaceOwnerMembership({ coreDb: core.coreDb, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Bridge close recovery');
  const entry = createSchedulerAdmissionEntry(core.coreDb, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-${workspaceId}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_rc3_b9',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(core.coreDb, {
    entry,
    preparationInput: {},
  });
  bindSchedulerExecutionAttemptSession(core.coreDb, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(core.coreDb, {
    attemptId,
    inputRef: 'pkg_rc3_b9',
    bindingRef: 'sbx-binding-rc3-b9',
  });
  return attemptId;
}

type Verdict = { readonly value: unknown } | { readonly error: unknown } | 'pending';

type CloseObservation = 'await-settlement' | 'allow-pending';

/** Observe one call without losing a rejection while the Host sends its status. */
function observe(call: (signal: AbortSignal) => Promise<unknown>) {
  const abort = new AbortController();
  let outcome: Verdict = 'pending';
  const settled = call(abort.signal).then(
    (value) => {
      outcome = { value };
    },
    (error: unknown) => {
      // Compare the public refusal (status and code), not the message text.
      const { status, code } = error as { status?: unknown; code?: unknown };
      outcome = { error: status !== undefined || code !== undefined ? { status, code } : error };
    }
  );
  return {
    async verdict(observation: CloseObservation): Promise<Verdict> {
      // A completed Sync can still leave the caller's storage read in flight.
      if (observation === 'await-settlement') {
        await settled;
        return outcome;
      }
      // Only the residue and queued Stop cases allow the call to keep waiting.
      for (let turn = 0; turn < 20 && outcome === 'pending'; turn += 1)
        await new Promise<void>((resolve) => setImmediate(resolve));
      const seen = outcome;
      if (seen === 'pending') {
        abort.abort();
        await settled;
      }
      return seen;
    },
  };
}

/**
 * Runs a Sandbox, starts its idle bridge.close, lets the Host report `closeStatus` for it and
 * loses the close reply. A reopened Core then recovers the close from the durable status.
 */
async function recoverAfterLostClose(
  closeStatus: (incarnationId: string) => HostObjectStatus,
  observation: CloseObservation
) {
  const core = await openCore();
  const host = {};
  const live = openExchange(core, host);
  const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000b9';
  const deleteRequestId = 'd'.repeat(64);
  const attemptId = await openAttempt(core);
  try {
    const started = live.startSandboxObject({
      spec: {
        incarnationId,
        sandboxId: incarnationId,
        attemptId,
        leaseId: attemptId,
        packageSnapshotId: 'pkg_rc3_b9',
        backendSessionId: incarnationId,
        originPhysicalEpoch: EPOCH,
        createRequestId: 'c'.repeat(64),
        deleteRequestId,
        imageDigest: DIGEST,
        sandboxBindingRef: 'sbx-binding-rc3-b9',
        sandboxIntegrationBindingRef: 'integration-binding-rc3-b9',
        policyIntent: {},
        storage: {
          attachmentGeneration: 1,
          layoutDigest: DIGEST,
          scopeDigest: DIGEST,
          storageRef: 'wst_rc3_b9',
          targets: [{ target: '/openkit/threads', volumeRef: 'vol_rc3_b9' }],
        },
      },
    });
    await expect.poll(async () => (await readDesired(core, incarnationId)).want).toBe('run');
    const first = await live.exchange(host, sync(core, 1, 0, []));
    const running = await live.exchange(
      host,
      sync(core, 2, first.revision, [
        { id: incarnationId, kind: 'sandbox', phase: 'running', attempt: 1, facts: RUNNING_FACTS },
      ])
    );
    expect(await started).toMatchObject({ state: 'created' });

    // Idle bridge.close: Core withdraws the Sandbox and the Host reports its close status.
    const lostClose = observe((signal) =>
      live.closeSandboxBridge({ incarnationId, sandboxId: incarnationId, signal })
    );
    await expect.poll(async () => (await readDesired(core, incarnationId)).want).toBe('absent');
    const reported = await live.exchange(
      host,
      sync(core, 3, running.revision, [closeStatus(incarnationId)])
    );
    // Report the same status again without advancing the close.
    await live.exchange(host, sync(core, 4, reported.revision, [closeStatus(incarnationId)]));
    const liveResult = await lostClose.verdict(observation);
    const beforeRecovery = await readDesired(core, incarnationId);

    // The close reply is lost. A reopened Core recovers the close from the durable status;
    // consumeResult is the caller's only path to journal the idle close step as completed.
    const reopened = openExchange(core, host);
    const consumed: Readonly<Record<string, unknown>>[] = [];
    const recovery = observe((signal) =>
      reopened.recoverSandboxObject({
        incarnationId,
        sandboxId: incarnationId,
        operation: 'bridge.close',
        originPhysicalEpoch: EPOCH,
        deleteRequestId,
        signal,
        consumeResult: async (value) => {
          consumed.push(value);
        },
      })
    );
    await reopened.exchange(host, sync(core, 5, reported.revision, [closeStatus(incarnationId)]));
    const recovered = await recovery.verdict(observation);
    const afterRecovery = await readDesired(core, incarnationId);
    return { live: liveResult, recovered, consumed, beforeRecovery, afterRecovery, incarnationId };
  } finally {
    closeTestCoreDb(core.coreDb);
  }
}

const REFUSED = { error: { status: 409, code: 'recovery_required' } };

describe('RC3 B9 bridge.close recovery uses the live closure verdict', () => {
  it.each([
    [
      'unknown',
      (id: string): HostObjectStatus => ({
        id,
        kind: 'sandbox',
        phase: 'unknown',
        attempt: 1,
        what: 'bridge.close',
        inspection: 'pending',
      }),
      REFUSED,
    ],
    [
      'failed with residue present',
      (id: string): HostObjectStatus => ({
        id,
        kind: 'sandbox',
        phase: 'failed',
        attempt: 1,
        cause: 'bridge_close_failed',
        residue: 'present',
      }),
      'pending',
    ],
  ] as const)(
    'B9 (bridge closure verdict, live = recovery): a lost bridge.close reply with a durable %s status recovers with the live verdict (refused or still waiting), never closed: no completed journal step and no release',
    async (_variant, status, liveVerdict) => {
      const run = await recoverAfterLostClose(
        status,
        liveVerdict === 'pending' ? 'allow-pending' : 'await-settlement'
      );
      // Live close does not accept this status as closure (X closeSandboxBridge): on main it
      // refuses unknown and keeps waiting on failed with residue present.
      expect(run.live).toEqual(liveVerdict);
      // Deciding assertion: recovery reaches the live verdict, never closure.
      expect(run.recovered).toEqual(run.live);
      expect(run.consumed).toEqual([]);
      expect(run.afterRecovery).toEqual(run.beforeRecovery);
      // No release: the row, including its recorded status, is unchanged by recovery.
      expect(run.afterRecovery).toMatchObject({
        want: 'absent',
        lastStatus: status(run.incarnationId),
      });
    }
  );

  it('B9 (bridge closure proof): a releasing status on a step other than bridge.close (a queued Stop under want absent) is not closure proof, so recovery does not complete', async () => {
    const stopping = (id: string): HostObjectStatus => ({
      id,
      kind: 'sandbox',
      phase: 'releasing',
      attempt: 1,
      step: 'sandbox.stop',
      startedAtMs: 0,
      deadlineMs: 0,
    });
    const run = await recoverAfterLostClose(stopping, 'allow-pending');
    // Deciding assertion: refused or still waiting, never closed.
    expect([REFUSED, 'pending']).toContainEqual(run.recovered);
    expect(run.consumed).toEqual([]);
    expect(run.afterRecovery).toEqual(run.beforeRecovery);
    expect(run.afterRecovery).toMatchObject({
      want: 'absent',
      lastStatus: stopping(run.incarnationId),
    });
  });

  it('B9 control (bridge closure verdict): a lost bridge.close reply with a verified releasing status recovers as closed and completes once', async () => {
    const releasing = (id: string): HostObjectStatus => ({
      id,
      kind: 'sandbox',
      phase: 'releasing',
      attempt: 1,
      step: 'bridge.close',
      startedAtMs: 0,
      deadlineMs: 0,
    });
    const run = await recoverAfterLostClose(releasing, 'await-settlement');
    const closed = { sandboxId: run.incarnationId, state: 'closed' };
    expect(run.live).toEqual({ value: closed });
    expect(run.recovered).toEqual({ value: closed });
    expect(run.consumed).toEqual([closed]);
    expect(run.afterRecovery).toEqual(run.beforeRecovery);
  });
});
