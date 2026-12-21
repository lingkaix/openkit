// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import {
  inspectCoreHarnessConsumption,
  readCoreHarnessConsumption,
  recordCoreHarnessConsumption,
} from '../runtime/core-journal-records.js';
import {
  acknowledgeNanoHostHarnessResult,
  copyNanoHostMeasuredHarnessIdentity,
  createNanoHostHarnessRuntime,
  dispatchNanoHostHarnessOperation,
  harnessSlotRequest,
  hasQueuedNanoHostHarnessOperation,
  inspectNanoHostIdleCloseConsumption,
  listNanoHostMeasuredHarnessIdentities,
  openNanoHostHarnessHandle,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readNanoHostHarnessSlot,
  readNanoHostMeasuredHarnessIdentity,
  readNanoHostThreadHandleLaunch,
  removeNanoHostSandboxRuntimeByBinding,
  removeNanoHostSandboxRuntimeForHarness,
} from '../runtime/nanohost-harness-records.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { testNanoHostParticipantOwner } from '../test-support/nanohost-harness.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { fixtureSandboxIdentity as nanoHostSandboxId } from '../test-support/sandbox-identity.js';
import { setTestNanoHostSandboxSlots } from '../test-support/sandbox-volume-fixture.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb, openCoreReadDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { postedCommand } from './test-support/control-store-pool.fixture.js';
import { readNanoHostHarnessInstanceIds } from './test-support/control-store-worker-client.fixture.js';
import {
  nanoHostReady,
  nanoHostTarget,
  nanoHostUnknownKernel,
  nanoHostWorkerFixture,
  prepareNanoHostTarget,
} from './test-support/nanohost-worker-client.fixture.js';

const timestamp = '2026-11-20T00:00:00.000Z';
const physicalEpoch = 'hepoch_019af584-eeee-7abc-8123-456789abcdef';
const imageDigest = `sha256:${'a'.repeat(64)}`;
const otherDigest = `sha256:${'b'.repeat(64)}`;
const runtimeTargetId = 'fixture-nanohost-target';

function runtimeFacts(name: string) {
  return {
    adapterId: 'codex',
    adapterVersion: 'fixture',
    harnessBindingRef: `harness-binding-${name}`,
    harnessCompatibilityKey: 'b'.repeat(64),
    harnessInstanceId: `harness-${name}`,
    imageDigest,
    originPhysicalEpoch: physicalEpoch,
    runtimeTargetId,
    sandboxBindingRef: `sandbox-binding-${name}`,
    sandboxCompatibilityKey: 'd'.repeat(64),
    sandboxIntegrationBindingRef: `integration-binding-${name}`,
    sandboxRuntimeId: testEntityId('sbxi', name),
    timestamp,
  };
}

function sessionFacts(name: string) {
  return {
    bindingCompatibilityKey: 'c'.repeat(64),
    launchId: `session-${name}`,
    harnessHandleId: `session-binding-${name}`,
    effectiveSetupGeneration: 1,
    harnessInstanceId: `harness-${name}`,
    threadId: `thread-${name}`,
    timestamp,
    workspaceId: `workspace-${name}`,
  };
}

function prepareHarnessOperation(
  core: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessSlotRequest>[0],
  owner: { readonly sqlite: Database.Database }
) {
  const request = harnessSlotRequest(input);
  return prepareNanoHostHarnessOperation(
    { ...input, body: request.body },
    readNanoHostHarnessSlot(core, owner, request)
  );
}

function withHarnessOwner(
  exercise: (owner: { readonly sqlite: Database.Database }, reopenReadOnly: () => void) => void
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-harness-owner-'));
  const path = join(root, 'state.sqlite');
  const owner = { sqlite: new Database(path) };
  try {
    const { sqlite } = owner;
    sqlite.pragma('foreign_keys = ON');
    migrate(drizzle(sqlite), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/', import.meta.url)
      ),
    });
    sandboxFixture(path)('readyTarget', {
      allocation: {
        targetId: runtimeTargetId,
        deploymentId: 'fixture-deployment',
        identityId: 'fixture-identity',
        observedAt: timestamp,
      },
      physicalEpoch,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    });
    setTestNanoHostSandboxSlots(sqlite, runtimeTargetId, 3);
    exercise(owner, () => {
      owner.sqlite.close();
      owner.sqlite = new Database(path, { fileMustExist: true, readonly: true });
    });
  } finally {
    if (owner.sqlite.open) owner.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it('keeps measured lineage after exact Sandbox removal without removing a sibling binding', () => {
  withHarnessOwner((owner, reopenReadOnly) => {
    const retiredRuntime = runtimeFacts('retired');
    const retiredSession = sessionFacts('retired');
    const siblingSession = sessionFacts('sibling');
    const write = (action: () => void) => owner.sqlite.transaction(action).immediate();
    expect(() =>
      write(() =>
        createNanoHostHarnessRuntime(owner, {
          ...retiredRuntime,
          originPhysicalEpoch: 'hepoch_019af584-ffff-7abc-8123-456789abcdef',
        })
      )
    ).toThrow('NanoHost Sandbox publication physical Epoch is not current.');

    sandboxFixture(owner.sqlite.name)('register', {
      runtimes: [retiredRuntime, runtimeFacts('sibling')],
      handles: [retiredSession, siblingSession],
    });
    expect(readNanoHostThreadHandleLaunch(owner, retiredSession)).toEqual({
      launchId: retiredSession.launchId,
    });

    const conflictingSession = {
      ...sessionFacts('conflicting'),
      harnessInstanceId: siblingSession.harnessInstanceId,
      threadId: retiredSession.threadId,
      workspaceId: retiredSession.workspaceId,
    };
    // The lookup must fail closed on ambiguous handles. JOIN owns resident exclusion.
    expect(() =>
      write(() => {
        openNanoHostHarnessHandle(owner, conflictingSession);
        readNanoHostThreadHandleLaunch(owner, retiredSession);
      })
    ).toThrow('NanoHost Harness already has a current AgentSession for this Thread.');
    expect(
      readNanoHostMeasuredHarnessIdentity(owner, conflictingSession.harnessHandleId)
    ).toBeNull();

    sandboxFixture(owner.sqlite.name)('stopHarness', retiredRuntime);
    reopenReadOnly();
    expect(readNanoHostThreadHandleLaunch(owner, retiredSession)).toBeNull();
    expect(readNanoHostMeasuredHarnessIdentity(owner, retiredSession.harnessHandleId)).toBe(
      imageDigest
    );
    expect(readNanoHostThreadHandleLaunch(owner, siblingSession)).toEqual({
      launchId: siblingSession.launchId,
    });
    expect(owner.sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});

it('returns the last genuine A-B-A binding after Sandbox removal and reopen', () => {
  withHarnessOwner((owner, reopenReadOnly) => {
    const session = sessionFacts('rebound');
    // B and the return to A can commit in the same millisecond.
    const reboundAt = '2026-11-20T00:00:01.000Z';
    for (const [name, digest, boundAt] of [
      ['first', imageDigest, timestamp],
      ['second', otherDigest, reboundAt],
      ['third', imageDigest, reboundAt],
    ] as const) {
      const runtime = { ...runtimeFacts(name), imageDigest: digest, timestamp: boundAt };
      sandboxFixture(owner.sqlite.name)('register', {
        runtimes: [runtime],
        handles: [{ ...session, harnessInstanceId: runtime.harnessInstanceId, timestamp: boundAt }],
      });
      expect(readNanoHostMeasuredHarnessIdentity(owner, session.harnessHandleId)).toBe(digest);
      sandboxFixture(owner.sqlite.name)('stopHarness', runtime);
    }
    reopenReadOnly();
    expect(readNanoHostMeasuredHarnessIdentity(owner, session.harnessHandleId)).toBe(imageDigest);
    expect(listNanoHostMeasuredHarnessIdentities(owner, session.harnessHandleId)).toEqual([
      imageDigest,
      otherDigest,
    ]);
  });
});

it('refuses a contradicting live digest copy and leaves an exact copy idempotent', () => {
  withHarnessOwner((owner, reopenReadOnly) => {
    const original = sessionFacts('original');
    const sibling = sessionFacts('sibling');
    sandboxFixture(owner.sqlite.name)('register', {
      runtimes: [
        runtimeFacts('original'),
        { ...runtimeFacts('sibling'), imageDigest: otherDigest },
      ],
      handles: [original, sibling],
    });
    const before = owner.sqlite.serialize();
    const copy = (digest: string) =>
      owner.sqlite
        .transaction(() =>
          copyNanoHostMeasuredHarnessIdentity(owner, {
            harnessHandleId: original.harnessHandleId,
            imageDigest: digest,
            timestamp: '2026-11-20T00:00:02.000Z',
          })
        )
        .immediate();
    expect(() => copy(otherDigest)).toThrow('conflicts with the live binding');
    expect(owner.sqlite.serialize()).toEqual(before);
    copy(imageDigest);
    expect(owner.sqlite.serialize()).toEqual(before);
    sandboxFixture(owner.sqlite.name)('stopHarness', runtimeFacts('original'));
    reopenReadOnly();
    expect(readNanoHostMeasuredHarnessIdentity(owner, original.harnessHandleId)).toBe(imageDigest);
    expect(listNanoHostMeasuredHarnessIdentities(owner, original.harnessHandleId)).toEqual([
      imageDigest,
    ]);
    expect(readNanoHostMeasuredHarnessIdentity(owner, sibling.harnessHandleId)).toBe(otherDigest);
  });
});

it('settles the original session-open result on Native and consumes it only on Core', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-k8-harness-core-'));
  const core = openCoreDb(root);
  try {
    applyMigrations(core);
    withHarnessOwner((owner, reopenReadOnly) => {
      const runtime = runtimeFacts('open');
      const session = {
        ...sessionFacts('open'),
        launchId: testEntityId('launch', 'live-harness-open'),
        threadId: testEntityId('th', 'live-harness-open'),
        workspaceId: testEntityId('ws', 'live-harness-open'),
      };
      sandboxFixture(owner.sqlite.name)('register', {
        runtimes: [{ ...runtime, maxActiveTurns: 1 }],
        handles: [session],
      });
      const command = owner.sqlite
        .transaction(() => {
          const prepared = prepareHarnessOperation(
            core,
            {
              harnessInstanceId: runtime.harnessInstanceId,
              operation: 'session.open',
              timestamp,
              body: {
                adapterId: runtime.adapterId,
                bindingCompatibilityKey: session.bindingCompatibilityKey,
                launchId: session.launchId,
                harnessHandleId: session.harnessHandleId,
                effectiveSetupGeneration: session.effectiveSetupGeneration,
                threadId: session.threadId,
                workspaceId: session.workspaceId,
                resume: null,
              },
            },
            owner
          ).command;
          // This fixture starts at the existing Worker dispatch ACK boundary.
          const bytes = JSON.stringify(prepared.body);
          owner.sqlite
            .prepare(`UPDATE harness_instance_records
            SET operation = 'session.open', operation_state = 'dispatched',
                operation_id = ?, operation_sequence = ?, command_body_json = ?, command_fingerprint = ?
            WHERE harness_instance_id = ?`)
            .run(
              prepared.operationId,
              prepared.sequence,
              bytes,
              createHash('sha256').update(bytes).digest('hex'),
              runtime.harnessInstanceId
            );
          return prepared;
        })
        .immediate();
      const input = {
        sandboxIntegrationBindingRef: runtime.sandboxIntegrationBindingRef,
        timestamp,
        result: {
          schemaVersion: 2 as const,
          harnessInstanceId: runtime.harnessInstanceId,
          operationId: command.operationId,
          sequence: command.sequence,
          disposition: 'succeeded' as const,
          body: {
            state: 'open',
            nativeHandleState: 'pending',
            nativeHandleDigest: null,
            maxActiveTurns: 1,
          },
        },
      };
      const settle = () =>
        sandboxFixture(owner.sqlite.name)('settleHarness', { dataRoot: core.dataRoot, input });
      expect(settle()).toBe('settled');
      expect(settle()).toBe('replayed');
      const fingerprint = owner.sqlite
        .prepare('SELECT result_fingerprint FROM harness_instance_records')
        .pluck()
        .get() as string;
      const key = {
        harnessBindingRef: runtime.harnessBindingRef,
        operationId: command.operationId,
        sequence: command.sequence,
        resultFingerprint: fingerprint,
      };
      expect(readCoreHarnessConsumption(core, key)).toBeNull();
      expect(
        owner.sqlite.prepare('SELECT native_handle_state FROM harness_handles').pluck().get()
      ).toBe('pending');

      reopenReadOnly();
      const consumerReceipt = JSON.stringify({
        workspaceId: session.workspaceId,
        turnId: 'turn-open',
        executionId: 'execution-open',
        stepId: 'consume-open',
      });
      const acknowledge = (receipt: string) =>
        core.sqlite
          .transaction(() =>
            acknowledgeNanoHostHarnessResult(
              core,
              { ...input, harnessBindingRef: key.harnessBindingRef, consumerReceipt: receipt },
              owner
            )
          )
          .immediate();
      acknowledge(consumerReceipt);
      acknowledge(consumerReceipt);
      expect(JSON.parse(readCoreHarnessConsumption(core, key)!)).toEqual(
        JSON.parse(consumerReceipt)
      );
      expect(() => acknowledge(consumerReceipt.replace('turn-open', 'other-turn'))).toThrow(
        /conflicts/
      );
      expect(
        core.sqlite
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'harness_instance_records'")
          .get()
      ).toBeUndefined();
    });
  } finally {
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function withQueuedHarness(
  exercise: (
    core: ReturnType<typeof openCoreDb>,
    owner: { readonly sqlite: Database.Database },
    reopenReadOnly: () => void
  ) => void
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-harness-queue-probe-'));
  const core = openCoreDb(root);
  try {
    applyMigrations(core);
    withHarnessOwner((owner, reopenReadOnly) => {
      const queued = runtimeFacts('queued');
      sandboxFixture(owner.sqlite.name)('register', { runtimes: [queued], handles: [] });
      owner.sqlite
        .transaction(() => {
          const request = {
            harnessInstanceId: queued.harnessInstanceId,
            operation: 'harness.drain' as const,
            timestamp,
            body: {},
          };
          const prepared = prepareHarnessOperation(core, request, owner);
          queueNanoHostHarnessOperation(
            core,
            { ...request, prepared },
            owner,
            testNanoHostParticipantOwner
          );
        })
        .immediate();
      exercise(core, owner, reopenReadOnly);
    });
  } finally {
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it('observes an exact empty Harness queue even when a sibling Integration has a command', () => {
  withQueuedHarness((_core, owner, reopenReadOnly) => {
    const idle = runtimeFacts('idle');
    sandboxFixture(owner.sqlite.name)('register', { runtimes: [idle] });
    reopenReadOnly();

    expect(hasQueuedNanoHostHarnessOperation(owner, idle.sandboxIntegrationBindingRef)).toBe(false);
  });
});

it('observes a queued Harness command read-only and leaves it for deciding dispatch', () => {
  withQueuedHarness((core, owner, reopenReadOnly) => {
    const queued = runtimeFacts('queued');
    const sandboxIntegrationBindingRef = queued.sandboxIntegrationBindingRef;
    const before = owner.sqlite.serialize();

    expect(hasQueuedNanoHostHarnessOperation(owner, sandboxIntegrationBindingRef)).toBe(true);
    expect(owner.sqlite.serialize()).toEqual(before);
    expect(
      owner.sqlite
        .transaction(() =>
          dispatchNanoHostHarnessOperation(
            core,
            { sandboxIntegrationBindingRef, now: () => timestamp },
            { owner, participantOwner: testNanoHostParticipantOwner }
          )
        )
        .immediate()
    ).toMatchObject({ harnessInstanceId: queued.harnessInstanceId, operation: 'harness.drain' });
    reopenReadOnly();
    expect(hasQueuedNanoHostHarnessOperation(owner, sandboxIntegrationBindingRef)).toBe(false);
  });
});

it('refuses foreign Integration bindings and finds no queued work on a retained stopped Sandbox when observing the Harness queue', () => {
  withQueuedHarness((_core, owner, reopenReadOnly) => {
    const retired = runtimeFacts('retired');
    sandboxFixture(owner.sqlite.name)('register', { runtimes: [retired], stop: retired });
    reopenReadOnly();

    expect(() => hasQueuedNanoHostHarnessOperation(owner, 'integration-binding-foreign')).toThrow(
      'NanoHost Sandbox Integration binding is missing or stale.'
    );
    expect(hasQueuedNanoHostHarnessOperation(owner, retired.sandboxIntegrationBindingRef)).toBe(
      false
    );
  });
});

it.each(['succeeded', 'unknown'] as const)(
  'requires the acknowledged Core idle close before changing only the original binding (%s)',
  (disposition) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-idle-nanohost-close-'));
    const core = openCoreDb(root);
    try {
      applyMigrations(core);
      withHarnessOwner((owner, reopenReadOnly) => {
        const runtime = runtimeFacts('closing-idle');
        const session = {
          ...sessionFacts('closing-idle'),
          launchId: testEntityId('launch', 'closing-idle'),
        };
        const sibling = {
          ...sessionFacts('occupied-sibling'),
          harnessInstanceId: runtime.harnessInstanceId,
        };
        const sandboxIntegrationBindingRef = runtime.sandboxIntegrationBindingRef;
        sandboxFixture(owner.sqlite.name)('register', {
          runtimes: [runtime],
          handles: [session, sibling],
        });
        const command = owner.sqlite
          .transaction(() => {
            const request = {
              harnessInstanceId: runtime.harnessInstanceId,
              operation: 'session.close' as const,
              timestamp,
              body: {
                launchId: session.launchId,
                harnessHandleId: session.harnessHandleId,
              },
            };
            const prepared = prepareHarnessOperation(core, request, owner);
            queueNanoHostHarnessOperation(
              core,
              { ...request, prepared },
              owner,
              testNanoHostParticipantOwner
            );
            return dispatchNanoHostHarnessOperation(
              core,
              { sandboxIntegrationBindingRef, now: () => timestamp },
              { owner, participantOwner: testNanoHostParticipantOwner }
            )!;
          })
          .immediate();
        const result = {
          schemaVersion: 2 as const,
          harnessInstanceId: command.harnessInstanceId,
          operationId: command.operationId,
          sequence: command.sequence,
          disposition,
          body:
            disposition === 'succeeded'
              ? { state: 'closed', privateState: 'absent', childState: 'absent' }
              : { reasonCode: 'outcome_unknown' },
        };
        const input = { sandboxIntegrationBindingRef, timestamp, result };
        const settle = () =>
          sandboxFixture(owner.sqlite.name)('settleHarness', { dataRoot: core.dataRoot, input });
        const before = owner.sqlite.serialize();
        expect(() => settle()).toThrow('idle close requires its original Core');
        expect(owner.sqlite.serialize()).toEqual(before);
        const { launchId, harnessHandleId, threadId, workspaceId } = session;
        const consumer = canonicalJsonText({
          workspaceId,
          threadId,
          launchId,
          harnessHandleId,
        });
        const key = {
          harnessBindingRef: runtime.harnessBindingRef,
          operationId: result.operationId,
          sequence: result.sequence,
          resultFingerprint: sha256CanonicalJson(result),
        };
        expect(inspectNanoHostIdleCloseConsumption(core, input, owner)).toEqual({ key, consumer });
        expect(
          inspectNanoHostIdleCloseConsumption(
            core,
            { ...input, result: { ...result, sequence: result.sequence + 1 } },
            owner
          )
        ).toBeNull();
        core.sqlite
          .transaction(() => recordCoreHarnessConsumption(core, key, consumer, timestamp))
          .immediate();
        expect(settle()).toBe('settled');
        reopenReadOnly();
        const version = owner.sqlite.pragma('data_version', { simple: true });
        expect(settle()).toBe('replayed');
        expect(owner.sqlite.pragma('data_version', { simple: true })).toBe(version);
        expect(readCoreHarnessConsumption(core, key)).toBe(consumer);
        expect(readNanoHostThreadHandleLaunch(owner, sibling)).toEqual({
          launchId: sibling.launchId,
        });
        const occupancy = owner.sqlite
          .prepare(
            'SELECT open_session_count AS occupied, operation_state AS operationState, drain_state AS drain FROM harness_instance_records'
          )
          .get();
        expect(occupancy).toEqual(
          disposition === 'succeeded'
            ? { occupied: 1, operationState: 'settled', drain: 'accepting' }
            : { occupied: 2, operationState: 'unknown', drain: 'draining' }
        );
      });
    } finally {
      core.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

it('8-05b: unretained Host and Workspace references do not release the original slot', () => {
  withHarnessOwner((owner) => {
    const incarnationId = testEntityId('sbxi', 'held-release');
    const workspaceId = testEntityId('ws', 'held-release');
    const threadId = testEntityId('th', 'held-release');
    const bindingRef = 'sandbox-binding-held';
    const runtime = {
      ...runtimeFacts('held'),
      originPhysicalEpoch: physicalEpoch,
      sandboxBindingRef: bindingRef,
      sandboxIntegrationBindingRef: 'integration-binding-held',
      sandboxRuntimeId: incarnationId,
    };
    const session = {
      ...sessionFacts('held'),
      threadId,
      workspaceId,
    };
    sandboxFixture(owner.sqlite.name)('register', { runtimes: [runtime], handles: [session] });
    const lifecycle = () =>
      owner.sqlite
        .prepare('SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
        .pluck()
        .get(incarnationId);
    const binding = () => readNanoHostThreadHandleLaunch(owner, { workspaceId, threadId });
    const workspaceCleanupReceipt = {
      kind: 'workspace-cleaned' as const,
      step: {
        execution: {
          owner: { kind: 'workspace' as const, workspaceId },
          executionId: 'held-release-execution',
        },
        stepId: 'held-release-step',
      },
      invocationId: 'held-release-invocation',
    };
    const hostDeleteReceipt = {
      requestId: 'a'.repeat(64),
      state: 'deleted' as const,
      proofKind: 'exact' as const,
      incarnationId,
      sandboxId: nanoHostSandboxId(incarnationId),
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
    };
    // Both envelopes have plausible shapes, but no deciding owner committed either result.
    const fabricated = {
      hostDeleteReceipt,
      workspaceCleanupReceipt,
      workspaceCleanupReceipts: [
        {
          attemptId: testEntityId('attempt', 'unretained-held-release'),
          receipt: workspaceCleanupReceipt,
        },
      ],
    };
    expect(
      removeNanoHostSandboxRuntimeByBinding(owner, bindingRef, testNanoHostParticipantOwner)
    ).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(binding()).toEqual({ launchId: session.launchId });
    expect(
      removeNanoHostSandboxRuntimeForHarness(
        owner,
        runtime.harnessInstanceId,
        testNanoHostParticipantOwner,
        {
          ...fabricated,
          hostDeleteReceipt: { ...hostDeleteReceipt, incarnationId: testEntityId('sbxi', 'other') },
        }
      )
    ).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(binding()).toEqual({ launchId: session.launchId });
    const { workspaceCleanupReceipt: _legacyReceipt, ...retainedProofShape } = fabricated;
    expect(
      removeNanoHostSandboxRuntimeByBinding(
        owner,
        bindingRef,
        testNanoHostParticipantOwner,
        retainedProofShape as unknown as Parameters<typeof removeNanoHostSandboxRuntimeByBinding>[3]
      )
    ).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(
      removeNanoHostSandboxRuntimeByBinding(
        owner,
        bindingRef,
        testNanoHostParticipantOwner,
        fabricated
      )
    ).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(binding()).toEqual({ launchId: session.launchId });
  });
});

function seedReadyNanoHostSandbox(
  path: string,
  epoch: string,
  fixture: { id: string; binding: string; integration: string }
) {
  const native = new Database(path, { fileMustExist: true });
  try {
    expect(
      native
        .prepare(`INSERT INTO sandbox_runtime_records (
    sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
    sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
    max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
    drain_state, cleanup_state, created_at, updated_at, idle_expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'shared-worker',
    2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?, ?)`)
        .run(
          fixture.id,
          nanoHostTarget.targetId,
          epoch,
          fixture.binding,
          fixture.integration,
          'd'.repeat(64),
          `sha256:${'c'.repeat(64)}`,
          nanoHostReady.observedAt,
          nanoHostReady.observedAt,
          '2026-11-21T00:05:00.000Z'
        ).changes
    ).toBe(1);
  } finally {
    native.close();
  }
}

it('lets exact RuntimeTarget and Harness polls proceed while completion awaits serving FULL', async () => {
  const f = await nanoHostWorkerFixture();
  for (const target of [nanoHostTarget, nanoHostReady]) {
    const original = await prepareNanoHostTarget(f.owner, target);
    await expect(
      f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, original)
    ).resolves.toMatchObject({
      state: 'ready',
    });
  }
  const posted = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => posted.mockRestore());
  const poll = () =>
    f.owner.harnessTurnLifecycle.dispatch({
      sandboxIntegrationBindingRef: 'sandbox-integration',
    });
  seedReadyNanoHostSandbox(f.path, nanoHostReady.physicalEpoch, {
    id: 'sandbox-original',
    binding: 'sandbox-binding',
    integration: 'sandbox-integration',
  });
  const completed = vi.fn();
  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
    databaseKey: f.database,
    operation: 'nanohost-owner',
  });
  onTestFinished(() => pause.disarm());
  const writing = f.owner.harnessLifecycle({
    kind: 'runtime.create',
    adapterId: 'codex',
    adapterVersion: 'fixture',
    harnessBindingRef: 'harness-binding',
    harnessCompatibilityKey: 'b'.repeat(64),
    harnessInstanceId: 'harness-original',
    imageDigest: `sha256:${'c'.repeat(64)}`,
    originPhysicalEpoch: nanoHostReady.physicalEpoch,
    runtimeTargetId: nanoHostTarget.targetId,
    sandboxBindingRef: 'sandbox-binding',
    sandboxCompatibilityKey: 'd'.repeat(64),
    sandboxIntegrationBindingRef: 'sandbox-integration',
    sandboxRuntimeId: 'sandbox-original',
    timestamp: nanoHostTarget.observedAt,
  });
  const observed = writing.then(completed);
  try {
    await Promise.race([pause.reached, observed]);
    expect(completed).not.toHaveBeenCalled();
    await expect(f.owner.readRuntimeTarget(nanoHostTarget.targetId)).resolves.toMatchObject({
      state: 'ready',
      value: { connectionGeneration: 1, ready: true },
    });
    expect(readNanoHostHarnessInstanceIds(f.path)).toEqual(['harness-original']);
    await expect(poll()).resolves.toBeNull();
    expect(completed).not.toHaveBeenCalled();
  } finally {
    pause.release();
    pause.disarm();
  }
  await expect(writing).resolves.toBeUndefined();
  await observed;
  expect(completed).toHaveBeenCalledTimes(1);
  await expect(poll()).resolves.toBeNull();
  expect(posted.mock.calls.map(([frame]) => postedCommand(frame))).not.toContainEqual(
    expect.objectContaining({
      operation: 'nanohost-owner',
      mutation: expect.objectContaining({
        kind: 'harness-turn-lifecycle',
        input: expect.objectContaining({ kind: 'operation.dispatch' }),
      }),
    })
  );
});

it('commits the original Core idle close receipt before the Native FULL acknowledgement', async () => {
  const f = await nanoHostWorkerFixture();
  const core = openCoreReadDb(f.root);
  try {
    await f.writer.closeServerOwner(f.root, 'nanohost');
    const selected = await prepareNanoHostOwner(core, f.serving);
    if (selected.state !== 'ready') throw new Error('Expected the admitted NanoHost owner.');
    const { owner } = selected.value;
    const { harnessTurnLifecycle: lifecycle } = owner;
    for (const target of [nanoHostTarget, nanoHostReady]) {
      const original = await prepareNanoHostTarget(owner, target);
      await expect(
        owner.transitionRuntimeTarget(nanoHostUnknownKernel, original)
      ).resolves.toMatchObject({ state: 'ready' });
    }

    const now = new Date().toISOString();
    const harnessBindingRef = 'idle-close-harness-binding';
    const harnessInstanceId = 'idle-close-harness';
    const sandboxIntegrationBindingRef = 'idle-close-integration';
    seedReadyNanoHostSandbox(f.path, nanoHostReady.physicalEpoch, {
      id: 'idle-close-sandbox',
      binding: 'idle-close-sandbox-binding',
      integration: sandboxIntegrationBindingRef,
    });
    await owner.harnessLifecycle({
      kind: 'runtime.create',
      adapterId: 'codex',
      adapterVersion: 'fixture',
      harnessBindingRef,
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId,
      imageDigest: `sha256:${'c'.repeat(64)}`,
      originPhysicalEpoch: nanoHostReady.physicalEpoch,
      runtimeTargetId: nanoHostTarget.targetId,
      sandboxBindingRef: 'idle-close-sandbox-binding',
      sandboxCompatibilityKey: 'd'.repeat(64),
      sandboxIntegrationBindingRef,
      sandboxRuntimeId: 'idle-close-sandbox',
      timestamp: now,
    });
    const consumer = {
      workspaceId: allocateEntityId('ws'),
      threadId: allocateEntityId('th'),
      launchId: allocateEntityId('launch'),
      harnessHandleId: 'idle-close-agent-session',
    };
    await owner.harnessLifecycle({
      kind: 'session-binding.open',
      ...consumer,
      bindingCompatibilityKey: 'e'.repeat(64),
      effectiveSetupGeneration: 1,
      harnessInstanceId,
      timestamp: now,
    });
    const request = {
      harnessInstanceId,
      operation: 'session.close' as const,
      body: {
        launchId: consumer.launchId,
        harnessHandleId: consumer.harnessHandleId,
      },
      timestamp: now,
    };
    const slot = await owner.readSnapshot('nanohost.core-harness-slot', [
      harnessSlotRequest(request),
    ]);
    if (slot.state !== 'ready') throw new Error('Expected the original idle close.');
    const prepared = prepareNanoHostHarnessOperation(request, slot.value);
    await lifecycle.queue({ ...request, prepared });
    const dispatched = await lifecycle.dispatch({ sandboxIntegrationBindingRef });
    expect(dispatched).toMatchObject({ operation: 'session.close' });
    if (!dispatched) throw new Error('Expected the original idle close dispatch.');
    const result = {
      schemaVersion: 2 as const,
      harnessInstanceId,
      operationId: dispatched.operationId,
      sequence: dispatched.sequence,
      disposition: 'succeeded' as const,
      body: { state: 'closed', privateState: 'absent', childState: 'absent' },
    };
    const key = {
      harnessBindingRef,
      operationId: result.operationId,
      sequence: result.sequence,
      resultFingerprint: sha256CanonicalJson(result),
    };
    const settlementInput = { sandboxIntegrationBindingRef, timestamp: now, result };
    expect(inspectCoreHarnessConsumption(core, key)).toBeNull();

    const pause = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
      databaseKey: f.database,
      operation: 'nanohost-owner',
    });
    onTestFinished(() => pause.disarm());
    const settlement = lifecycle.settle(settlementInput);
    // An unexpected refusal must still release the Native pause handle.
    void settlement.catch(() => undefined);
    const receipt = { consumer: canonicalJsonText(consumer), acknowledgedAt: now };
    try {
      await pause.reached;
      expect(inspectCoreHarnessConsumption(core, key)).toEqual(receipt);
    } finally {
      pause.release();
      pause.disarm();
    }
    await expect(settlement).resolves.toBe('settled');
    const replayClock = new Date(Date.parse(now) + 1000).toISOString();
    await expect(lifecycle.settle({ ...settlementInput, timestamp: replayClock })).resolves.toBe(
      'replayed'
    );
    await lifecycle.acknowledge({
      result,
      harnessBindingRef,
      consumerReceipt: receipt.consumer,
      timestamp: replayClock,
    });
    expect(inspectCoreHarnessConsumption(core, key)).toEqual(receipt);
  } finally {
    core.sqlite.close();
  }
});
