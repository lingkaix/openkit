// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it } from 'vitest';
import {
  readCoreHarnessConsumption,
  recordCoreHarnessConsumption,
} from '../runtime/core-journal-records.js';
import {
  acknowledgeNanoHostHarnessResult,
  copyNanoHostMeasuredHarnessIdentity,
  createNanoHostHarnessRuntime,
  dispatchNanoHostHarnessOperation,
  hasQueuedNanoHostHarnessOperation,
  inspectNanoHostIdleCloseConsumption,
  listNanoHostMeasuredHarnessIdentities,
  openNanoHostAgentSessionBinding,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readNanoHostMeasuredHarnessIdentity,
  readNanoHostThreadAgentSessionBinding,
  removeNanoHostSandboxRuntimeForHarness,
  settleNanoHostHarnessOperation,
} from '../runtime/nanohost-harness-records.js';
import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  getNanoHostRuntimeTarget,
  upsertNanoHostRuntimeTarget,
} from '../runtime/nanohost-runtime-target-records.js';
import {
  activateWorkerStorageAttachment,
  getWorkerStorageBinding,
  type WorkerStorageBinding,
  type WorkerStoragePlacementRecord,
} from '../runtime/worker-storage-binding-records.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { reserveTestNanoHostSandbox } from '../test-support/nanohost-owner.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';

const timestamp = '2026-11-20T00:00:00.000Z';
const physicalEpoch = testEntityId('hepoch', 'epoch-e');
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
    sandboxCompatibilityKey: `sha256:${'d'.repeat(64)}`,
    sandboxIntegrationBindingRef: `integration-binding-${name}`,
    sandboxRuntimeId: `sandbox-${name}`,
    timestamp,
  };
}

let placementSerial = 0;

/** Promotes a reserved original so Harness admission sees a ready Sandbox. */
function admittingSandboxActivation(
  original: WorkerStoragePlacementRecord,
  binding: WorkerStorageBinding,
  connectionGeneration: number,
  sandboxBindingRef: string,
  now: string
) {
  const targets = binding.targets
    .filter(({ active }) => active)
    .map((storageTarget) => ({ ...storageTarget, initialized: true }));
  return {
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
    sandboxBindingRef,
    targets,
    now,
    createSuccess: {
      original,
      connectionGeneration,
      result: {
        sandboxId: original.providerAddress,
        state: original.providerAddress,
        providerNativeId: `native:${original.sandboxRuntimeId}`,
        storage: {
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          targets: targets.map(({ target, volumeRef, initialized }) => ({
            target,
            volumeRef,
            initialized,
          })),
        },
      },
    },
  };
}

function createAdmittedHarness(
  owner: { readonly sqlite: Database.Database },
  facts: ReturnType<typeof runtimeFacts> & { readonly maxActiveTurns?: number }
) {
  if (!owner.sqlite.inTransaction)
    throw new Error('Harness owner fixture admission requires a writer transaction.');
  const existing = owner.sqlite
    .prepare(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId, runtime_target_id AS runtimeTargetId
       FROM sandbox_runtime_records
       WHERE sandbox_binding_ref = ? AND release_proof_ref IS NULL`
    )
    .get(facts.sandboxBindingRef) as
    | { sandboxRuntimeId: string; runtimeTargetId: string }
    | undefined;
  if (existing) {
    createNanoHostHarnessRuntime(owner, {
      ...facts,
      sandboxRuntimeId: existing.sandboxRuntimeId,
      runtimeTargetId: existing.runtimeTargetId,
    });
    return;
  }
  const target = getNanoHostRuntimeTarget({ sqlite: owner.sqlite }, facts.runtimeTargetId);
  if (!target?.physicalEpoch)
    throw new Error('Harness owner fixture has no admitted RuntimeTarget.');
  placementSerial += 1;
  const placement = reserveTestNanoHostSandbox(owner.sqlite, {
    target,
    attemptId: testEntityId('attempt', `harness-owner-${placementSerial}`),
    workspaceId: `workspace-${facts.harnessInstanceId}`,
    threadId: `thread-${facts.harnessInstanceId}`,
    agentSessionId: `session-${facts.harnessInstanceId}`,
    now: facts.timestamp,
    projection: {
      sandboxBindingRef: facts.sandboxBindingRef,
      sandboxIntegrationBindingRef: facts.sandboxIntegrationBindingRef,
      sandboxCompatibilityKey: facts.sandboxCompatibilityKey,
      imageDigest: facts.imageDigest,
      environmentClass: 'fixture',
      maxOpenSessions: 2,
      maxHarnesses: 2,
      maxActiveTurns: facts.maxActiveTurns ?? 1,
    },
  });
  const stored = getWorkerStorageBinding(
    { sqlite: owner.sqlite },
    { storageRef: placement.storageRef }
  );
  if (!stored) throw new Error('Harness owner fixture reservation has no storage binding.');
  activateWorkerStorageAttachment(
    { sqlite: owner.sqlite },
    admittingSandboxActivation(
      placement,
      stored,
      target.connectionGeneration,
      facts.sandboxBindingRef,
      facts.timestamp
    )
  );
  // Keep the caller's Epoch. A foreign Epoch must still fail publication before admission.
  createNanoHostHarnessRuntime(owner, {
    ...facts,
    sandboxRuntimeId: placement.sandboxRuntimeId,
  });
}

function sessionFacts(name: string) {
  return {
    agentSessionCompatibilityKey: 'c'.repeat(64),
    agentSessionId: `session-${name}`,
    agentSessionRuntimeBindingId: `session-binding-${name}`,
    effectiveSetupGeneration: 1,
    harnessInstanceId: `harness-${name}`,
    threadId: `thread-${name}`,
    timestamp,
    workspaceId: `workspace-${name}`,
  };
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
    sqlite
      .transaction(() => {
        const target = allocateNanoHostRuntimeTargetConnectionGeneration(
          { sqlite },
          {
            targetId: runtimeTargetId,
            deploymentId: 'fixture-deployment',
            identityId: 'fixture-identity',
            observedAt: timestamp,
          }
        );
        upsertNanoHostRuntimeTarget(
          { sqlite },
          {
            ...target,
            freshEmpty: true,
            physicalEpoch,
            predecessorFenced: true,
            ready: true,
          }
        );
      })
      .immediate();
    exercise(owner, () => {
      owner.sqlite.close();
      owner.sqlite = new Database(path, { fileMustExist: true, readonly: true });
    });
  } finally {
    if (owner.sqlite.open) owner.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// CARRIED(n-slot): Worker storage placement is already held.
it.skipIf(process.env.OPENKIT_CARRIED_N_SLOT !== '1')(
  'keeps measured lineage after exact Sandbox removal without removing a sibling binding',
  () => {
    withHarnessOwner((owner, reopenReadOnly) => {
      const retiredRuntime = runtimeFacts('retired');
      const retiredSession = sessionFacts('retired');
      const siblingSession = sessionFacts('sibling');
      const write = (action: () => void) => owner.sqlite.transaction(action).immediate();
      expect(() =>
        write(() =>
          createNanoHostHarnessRuntime(owner, {
            ...retiredRuntime,
            originPhysicalEpoch: testEntityId('hepoch', 'epoch-f'),
          })
        )
      ).toThrow('NanoHost Sandbox publication physical Epoch is not current.');

      write(() => {
        createAdmittedHarness(owner, retiredRuntime);
        createAdmittedHarness(owner, runtimeFacts('sibling'));
        openNanoHostAgentSessionBinding(owner, retiredSession);
        openNanoHostAgentSessionBinding(owner, siblingSession);
      });
      expect(readNanoHostThreadAgentSessionBinding(owner, retiredSession)).toEqual({
        agentSessionId: retiredSession.agentSessionId,
      });

      const conflictingSession = {
        ...sessionFacts('conflicting'),
        harnessInstanceId: siblingSession.harnessInstanceId,
        threadId: retiredSession.threadId,
        workspaceId: retiredSession.workspaceId,
      };
      expect(() => write(() => openNanoHostAgentSessionBinding(owner, conflictingSession))).toThrow(
        'NanoHost Harness already has a current AgentSession for this Thread.'
      );
      expect(
        readNanoHostMeasuredHarnessIdentity(owner, conflictingSession.agentSessionRuntimeBindingId)
      ).toBeNull();

      write(() => removeNanoHostSandboxRuntimeForHarness(owner, retiredRuntime.harnessInstanceId));
      reopenReadOnly();
      expect(readNanoHostThreadAgentSessionBinding(owner, retiredSession)).toBeNull();
      expect(
        readNanoHostMeasuredHarnessIdentity(owner, retiredSession.agentSessionRuntimeBindingId)
      ).toBe(imageDigest);
      expect(readNanoHostThreadAgentSessionBinding(owner, siblingSession)).toEqual({
        agentSessionId: siblingSession.agentSessionId,
      });
      expect(owner.sqlite.pragma('foreign_key_check')).toEqual([]);
    });
  }
);

// CARRIED(p1-b2): Original Sandbox placement history requires qualified retirement.
it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
  'returns the last genuine A-B-A binding after Sandbox removal and reopen',
  () => {
    withHarnessOwner((owner, reopenReadOnly) => {
      const session = sessionFacts('rebound');
      // B and the return to A can commit in the same millisecond.
      const reboundAt = '2026-11-20T00:00:01.000Z';
      for (const [digest, boundAt] of [
        [imageDigest, timestamp],
        [otherDigest, reboundAt],
        [imageDigest, reboundAt],
      ] as const) {
        owner.sqlite
          .transaction(() => {
            createAdmittedHarness(owner, {
              ...runtimeFacts('rebound'),
              imageDigest: digest,
              timestamp: boundAt,
            });
            openNanoHostAgentSessionBinding(owner, { ...session, timestamp: boundAt });
          })
          .immediate();
        expect(
          readNanoHostMeasuredHarnessIdentity(owner, session.agentSessionRuntimeBindingId)
        ).toBe(digest);
        owner.sqlite
          .transaction(() =>
            removeNanoHostSandboxRuntimeForHarness(owner, session.harnessInstanceId)
          )
          .immediate();
      }
      reopenReadOnly();
      expect(readNanoHostMeasuredHarnessIdentity(owner, session.agentSessionRuntimeBindingId)).toBe(
        imageDigest
      );
      expect(
        listNanoHostMeasuredHarnessIdentities(owner, session.agentSessionRuntimeBindingId)
      ).toEqual([imageDigest, otherDigest]);
    });
  }
);

// CARRIED(n-slot): Worker storage placement is already held.
it.skipIf(process.env.OPENKIT_CARRIED_N_SLOT !== '1')(
  'refuses a contradicting live digest copy and leaves an exact copy idempotent',
  () => {
    withHarnessOwner((owner, reopenReadOnly) => {
      const original = sessionFacts('original');
      const sibling = sessionFacts('sibling');
      owner.sqlite
        .transaction(() => {
          createAdmittedHarness(owner, runtimeFacts('original'));
          createAdmittedHarness(owner, {
            ...runtimeFacts('sibling'),
            imageDigest: otherDigest,
          });
          openNanoHostAgentSessionBinding(owner, original);
          openNanoHostAgentSessionBinding(owner, sibling);
        })
        .immediate();
      const before = owner.sqlite.serialize();
      const copy = (digest: string) =>
        owner.sqlite
          .transaction(() =>
            copyNanoHostMeasuredHarnessIdentity(owner, {
              agentSessionRuntimeBindingId: original.agentSessionRuntimeBindingId,
              imageDigest: digest,
              timestamp: '2026-11-20T00:00:02.000Z',
            })
          )
          .immediate();
      expect(() => copy(otherDigest)).toThrow('conflicts with the live binding');
      expect(owner.sqlite.serialize()).toEqual(before);
      copy(imageDigest);
      expect(owner.sqlite.serialize()).toEqual(before);
      owner.sqlite
        .transaction(() =>
          removeNanoHostSandboxRuntimeForHarness(owner, original.harnessInstanceId)
        )
        .immediate();
      reopenReadOnly();
      expect(
        readNanoHostMeasuredHarnessIdentity(owner, original.agentSessionRuntimeBindingId)
      ).toBe(imageDigest);
      expect(
        listNanoHostMeasuredHarnessIdentities(owner, original.agentSessionRuntimeBindingId)
      ).toEqual([imageDigest]);
      expect(readNanoHostMeasuredHarnessIdentity(owner, sibling.agentSessionRuntimeBindingId)).toBe(
        otherDigest
      );
    });
  }
);

it('settles the original session-open result on Native and consumes it only on Core', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-k8-harness-core-'));
  const core = openCoreDb(root);
  try {
    applyMigrations(core);
    withHarnessOwner((owner, reopenReadOnly) => {
      const runtime = runtimeFacts('open');
      const session = {
        ...sessionFacts('open'),
        agentSessionId: testEntityId('as', 'live-harness-open'),
        threadId: testEntityId('th', 'live-harness-open'),
        workspaceId: testEntityId('ws', 'live-harness-open'),
      };
      const command = owner.sqlite
        .transaction(() => {
          createAdmittedHarness(owner, { ...runtime, maxActiveTurns: 1 });
          openNanoHostAgentSessionBinding(owner, session);
          const prepared = prepareNanoHostHarnessOperation(
            core,
            {
              harnessInstanceId: runtime.harnessInstanceId,
              operation: 'session.open',
              timestamp,
              body: {
                adapterId: runtime.adapterId,
                agentSessionCompatibilityKey: session.agentSessionCompatibilityKey,
                agentSessionId: session.agentSessionId,
                agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
        owner.sqlite
          .transaction(() => settleNanoHostHarnessOperation(core, input, owner))
          .immediate();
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
        owner.sqlite
          .prepare('SELECT lifecycle_state FROM agent_session_runtime_bindings')
          .pluck()
          .get()
      ).toBe('open');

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
  ) => void,
  beforeQueue?: (owner: { readonly sqlite: Database.Database }) => void
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-harness-queue-probe-'));
  const core = openCoreDb(root);
  try {
    applyMigrations(core);
    withHarnessOwner((owner, reopenReadOnly) => {
      beforeQueue?.(owner);
      const queued = runtimeFacts('queued');
      owner.sqlite
        .transaction(() => {
          createAdmittedHarness(owner, queued);
          const request = {
            harnessInstanceId: queued.harnessInstanceId,
            operation: 'harness.drain' as const,
            timestamp,
            body: {},
          };
          const prepared = prepareNanoHostHarnessOperation(core, request, owner);
          queueNanoHostHarnessOperation(core, { ...request, prepared }, owner);
        })
        .immediate();
      exercise(core, owner, reopenReadOnly);
    });
  } finally {
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// CARRIED(n-slot): Worker storage placement is already held.
it.skipIf(process.env.OPENKIT_CARRIED_N_SLOT !== '1')(
  'observes an exact empty Harness queue even when a sibling Integration has a command',
  () => {
    withQueuedHarness((_core, owner, reopenReadOnly) => {
      const idle = runtimeFacts('idle');
      owner.sqlite.transaction(() => createAdmittedHarness(owner, idle)).immediate();
      reopenReadOnly();

      expect(hasQueuedNanoHostHarnessOperation(owner, idle.sandboxIntegrationBindingRef)).toBe(
        false
      );
    });
  }
);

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
            { owner }
          )
        )
        .immediate()
    ).toMatchObject({ harnessInstanceId: queued.harnessInstanceId, operation: 'harness.drain' });
    reopenReadOnly();
    expect(hasQueuedNanoHostHarnessOperation(owner, sandboxIntegrationBindingRef)).toBe(false);
  });
});

it('refuses a foreign Integration binding when observing the Harness queue', () => {
  withQueuedHarness((_core, owner, reopenReadOnly) => {
    reopenReadOnly();
    expect(() => hasQueuedNanoHostHarnessOperation(owner, 'integration-binding-foreign')).toThrow(
      'NanoHost Sandbox Integration binding is missing or stale.'
    );
  });
});

// CARRIED(p1-b2): Original Sandbox placement history requires qualified retirement.
it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
  'refuses a retired Integration binding when observing the Harness queue',
  () => {
    const retired = runtimeFacts('retired');
    withQueuedHarness(
      (_core, owner, reopenReadOnly) => {
        reopenReadOnly();
        expect(() =>
          hasQueuedNanoHostHarnessOperation(owner, retired.sandboxIntegrationBindingRef)
        ).toThrow('NanoHost Sandbox Integration binding is missing or stale.');
      },
      (owner) => {
        owner.sqlite.transaction(() => createAdmittedHarness(owner, retired)).immediate();
        owner.sqlite
          .transaction(() =>
            removeNanoHostSandboxRuntimeForHarness(owner, retired.harnessInstanceId)
          )
          .immediate();
      }
    );
  }
);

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
          agentSessionId: testEntityId('as', 'closing-idle'),
        };
        const sibling = {
          ...sessionFacts('occupied-sibling'),
          harnessInstanceId: runtime.harnessInstanceId,
        };
        const sandboxIntegrationBindingRef = runtime.sandboxIntegrationBindingRef;
        const command = owner.sqlite
          .transaction(() => {
            createAdmittedHarness(owner, runtime);
            openNanoHostAgentSessionBinding(owner, session);
            openNanoHostAgentSessionBinding(owner, sibling);
            const request = {
              harnessInstanceId: runtime.harnessInstanceId,
              operation: 'session.close' as const,
              timestamp,
              body: {
                agentSessionId: session.agentSessionId,
                agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
              },
            };
            const prepared = prepareNanoHostHarnessOperation(core, request, owner);
            queueNanoHostHarnessOperation(core, { ...request, prepared }, owner);
            return dispatchNanoHostHarnessOperation(
              core,
              { sandboxIntegrationBindingRef, now: () => timestamp },
              { owner }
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
          owner.sqlite
            .transaction(() => settleNanoHostHarnessOperation(core, input, owner))
            .immediate();
        const before = owner.sqlite.serialize();
        expect(() => settle()).toThrow('idle close requires its original Core');
        expect(owner.sqlite.serialize()).toEqual(before);
        const { agentSessionId, agentSessionRuntimeBindingId, threadId, workspaceId } = session;
        const consumer = canonicalJsonText({
          workspaceId,
          threadId,
          agentSessionId,
          agentSessionRuntimeBindingId,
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
        expect(
          owner.sqlite.transaction(() => settleNanoHostHarnessOperation(core, input, owner))()
        ).toBe('replayed');
        expect(readCoreHarnessConsumption(core, key)).toBe(consumer);
        expect(readNanoHostThreadAgentSessionBinding(owner, sibling)).toEqual({
          agentSessionId: sibling.agentSessionId,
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
