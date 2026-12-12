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
  removeNanoHostSandboxRuntimeByBinding,
  removeNanoHostSandboxRuntimeForHarness,
  settleNanoHostHarnessOperation,
} from '../runtime/nanohost-harness-records.js';
import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  upsertNanoHostRuntimeTarget,
} from '../runtime/nanohost-runtime-target-records.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { testNanoHostParticipantOwner } from '../test-support/nanohost-harness.js';
import { fixtureSandboxIdentity as nanoHostSandboxId } from '../test-support/sandbox-identity.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';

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
    sandboxRuntimeId: `sandbox-${name}`,
    timestamp,
  };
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
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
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

    write(() => {
      createNanoHostHarnessRuntime(owner, retiredRuntime);
      createNanoHostHarnessRuntime(owner, runtimeFacts('sibling'));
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
});

it('returns the last genuine A-B-A binding after Sandbox removal and reopen', () => {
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
          createNanoHostHarnessRuntime(owner, {
            ...runtimeFacts('rebound'),
            imageDigest: digest,
            timestamp: boundAt,
          });
          openNanoHostAgentSessionBinding(owner, { ...session, timestamp: boundAt });
        })
        .immediate();
      expect(readNanoHostMeasuredHarnessIdentity(owner, session.agentSessionRuntimeBindingId)).toBe(
        digest
      );
      owner.sqlite
        .transaction(() => removeNanoHostSandboxRuntimeForHarness(owner, session.harnessInstanceId))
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
});

it('refuses a contradicting live digest copy and leaves an exact copy idempotent', () => {
  withHarnessOwner((owner, reopenReadOnly) => {
    const original = sessionFacts('original');
    const sibling = sessionFacts('sibling');
    owner.sqlite
      .transaction(() => {
        createNanoHostHarnessRuntime(owner, runtimeFacts('original'));
        createNanoHostHarnessRuntime(owner, {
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
      .transaction(() => removeNanoHostSandboxRuntimeForHarness(owner, original.harnessInstanceId))
      .immediate();
    reopenReadOnly();
    expect(readNanoHostMeasuredHarnessIdentity(owner, original.agentSessionRuntimeBindingId)).toBe(
      imageDigest
    );
    expect(
      listNanoHostMeasuredHarnessIdentities(owner, original.agentSessionRuntimeBindingId)
    ).toEqual([imageDigest]);
    expect(readNanoHostMeasuredHarnessIdentity(owner, sibling.agentSessionRuntimeBindingId)).toBe(
      otherDigest
    );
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
        agentSessionId: testEntityId('as', 'live-harness-open'),
        threadId: testEntityId('th', 'live-harness-open'),
        workspaceId: testEntityId('ws', 'live-harness-open'),
      };
      const command = owner.sqlite
        .transaction(() => {
          createNanoHostHarnessRuntime(owner, { ...runtime, maxActiveTurns: 1 });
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
          .transaction(() =>
            settleNanoHostHarnessOperation(core, input, owner, testNanoHostParticipantOwner)
          )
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
  ) => void
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-harness-queue-probe-'));
  const core = openCoreDb(root);
  try {
    applyMigrations(core);
    withHarnessOwner((owner, reopenReadOnly) => {
      const queued = runtimeFacts('queued');
      owner.sqlite
        .transaction(() => {
          createNanoHostHarnessRuntime(owner, queued);
          const request = {
            harnessInstanceId: queued.harnessInstanceId,
            operation: 'harness.drain' as const,
            timestamp,
            body: {},
          };
          const prepared = prepareNanoHostHarnessOperation(core, request, owner);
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
    owner.sqlite.transaction(() => createNanoHostHarnessRuntime(owner, idle)).immediate();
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

it('refuses foreign and retired Integration bindings when observing the Harness queue', () => {
  withQueuedHarness((_core, owner, reopenReadOnly) => {
    const retired = runtimeFacts('retired');
    owner.sqlite
      .transaction(() => {
        createNanoHostHarnessRuntime(owner, retired);
        removeNanoHostSandboxRuntimeForHarness(owner, retired.harnessInstanceId);
      })
      .immediate();
    reopenReadOnly();

    for (const binding of ['integration-binding-foreign', retired.sandboxIntegrationBindingRef]) {
      expect(() => hasQueuedNanoHostHarnessOperation(owner, binding)).toThrow(
        'NanoHost Sandbox Integration binding is missing or stale.'
      );
    }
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
          agentSessionId: testEntityId('as', 'closing-idle'),
        };
        const sibling = {
          ...sessionFacts('occupied-sibling'),
          harnessInstanceId: runtime.harnessInstanceId,
        };
        const sandboxIntegrationBindingRef = runtime.sandboxIntegrationBindingRef;
        const command = owner.sqlite
          .transaction(() => {
            createNanoHostHarnessRuntime(owner, runtime);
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
          owner.sqlite
            .transaction(() =>
              settleNanoHostHarnessOperation(core, input, owner, testNanoHostParticipantOwner)
            )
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
          owner.sqlite.transaction(() =>
            settleNanoHostHarnessOperation(core, input, owner, testNanoHostParticipantOwner)
          )()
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
    owner.sqlite
      .prepare(`INSERT INTO sandbox_runtime_records (
        sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
        sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
        max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state, drain_state,
        cleanup_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?)`)
      .run(
        incarnationId,
        runtimeTargetId,
        physicalEpoch,
        bindingRef,
        runtime.sandboxIntegrationBindingRef,
        runtime.sandboxCompatibilityKey,
        imageDigest,
        timestamp,
        timestamp
      );
    owner.sqlite
      .transaction(() => {
        createNanoHostHarnessRuntime(owner, runtime);
        openNanoHostAgentSessionBinding(owner, session);
      })
      .immediate();
    const lifecycle = () =>
      owner.sqlite
        .prepare('SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
        .pluck()
        .get(incarnationId);
    const binding = () => readNanoHostThreadAgentSessionBinding(owner, { workspaceId, threadId });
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
    expect(removeNanoHostSandboxRuntimeByBinding(owner, bindingRef)).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(binding()).toEqual({ agentSessionId: session.agentSessionId });
    expect(
      removeNanoHostSandboxRuntimeForHarness(owner, runtime.harnessInstanceId, {
        ...fabricated,
        hostDeleteReceipt: { ...hostDeleteReceipt, incarnationId: testEntityId('sbxi', 'other') },
      })
    ).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(binding()).toEqual({ agentSessionId: session.agentSessionId });
    const { workspaceCleanupReceipt: _legacyReceipt, ...retainedProofShape } = fabricated;
    expect(
      removeNanoHostSandboxRuntimeByBinding(
        owner,
        bindingRef,
        retainedProofShape as unknown as Parameters<typeof removeNanoHostSandboxRuntimeByBinding>[2]
      )
    ).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(removeNanoHostSandboxRuntimeByBinding(owner, bindingRef, fabricated)).toBe('incomplete');
    expect(lifecycle()).toBe('open');
    expect(binding()).toEqual({ agentSessionId: session.agentSessionId });
  });
});
