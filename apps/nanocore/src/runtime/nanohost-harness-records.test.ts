import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
  schedulerAdmissionInputHash,
} from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  ControlStoreWorkerError,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { beginSandboxStopInTransaction } from '../storage/sandbox-stop-atomic.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  seedAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import {
  acknowledgeTestExternalWorkspaceConsumer,
  dispatchNanoHostHarnessOperation as dispatchFixtureHarnessOperation,
  queueNanoHostHarnessOperation,
  settleNanoHostHarnessOperation,
} from '../test-support/nanohost-harness.js';
import {
  readTestNativeAttemptEvidence,
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostCompletedWorkspaceHandoff,
} from '../test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { readAdmittedTestNanoHostRefusing } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { EXECUTION_ATTEMPT_BUDGET_MS } from './execution-attempt-records.js';
import {
  copyNanoHostMeasuredHarnessIdentity,
  createNanoHostHarnessRuntime,
  deriveNanoHostAgentSessionCompatibilityKey,
  drainNanoHostHarnessAdmission,
  drainNanoHostSandboxAdmission,
  expireNanoHostHarnessQueuedOperation,
  fenceNanoHostSandboxRuntime,
  inspectNanoHostAgentSessionContinuity,
  listNanoHostMeasuredHarnessIdentities,
  markNanoHostHarnessOperationUnknown,
  openNanoHostAgentSessionBinding,
  prepareNanoHostHarnessOperation,
  readConsumedNanoHostHarnessResult,
  readNanoHostHarnessCloseReceiver,
  readNanoHostMeasuredHarnessIdentity,
  readNanoHostThreadAgentSessionBinding,
  removeNanoHostSandboxRuntimeByBinding,
  removeNanoHostSandboxRuntimeForHarness,
} from './nanohost-harness.js';
import {
  removeNanoHostSandboxRuntimeByBinding as decideRemoveByBinding,
  removeNanoHostSandboxRuntimeForHarness as decideRemoveForHarness,
  requireNanoHostLoginRemoval,
} from './nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { writeWorkerControlAcceptedRecord } from './worker-control-records.js';

const now = '2098-08-21T00:00:00.000Z';
const submissionDeadline = new Date(Date.parse(now) + EXECUTION_ATTEMPT_BUDGET_MS).toISOString();

function dispatchNanoHostHarnessOperation(
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof dispatchFixtureHarnessOperation>[1]
) {
  return dispatchFixtureHarnessOperation(coreDb, { now: () => now, ...input });
}
/** Proves the private deciding reason and the public storage hold on the same command. */
async function expectHarnessPreparationRefusal(
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof queueNanoHostHarnessOperation>[1],
  reason: string
) {
  expect(() =>
    readAdmittedTestNanoHostRefusing(coreDb, (sqlite) =>
      prepareNanoHostHarnessOperation(coreDb, input, { sqlite })
    )
  ).toThrow(reason);
  await expect(queueNanoHostHarnessOperation(coreDb, input)).rejects.toMatchObject({
    code: 'operation_storage_unavailable',
    status: 503,
  });
}

const physicalEpoch = 'hepoch_019af584-0002-7abc-8123-456789abcdef';
afterEach(shutdownControlStoreWorkerClient);

describe('Workspace invocation deadline and exclusion controls', () => {
  it('T2 refuses changed queued input and preserves the original Thread exclusion', async () => {
    const db = await openOpeningBindingDb('openkit-harness-input-exclusion-');
    try {
      await seedSubmittedAttempt(db);
      const input = {
        body: concurrentTurnStartBody(1),
        harnessInstanceId: 'harness-1',
        operation: 'turn.start' as const,
        timestamp: now,
      };
      expect(await queueNanoHostHarnessOperation(db, input)).toBe(0);
      const before = serializeFixtureAuthority(db);
      await expect(
        queueNanoHostHarnessOperation(db, {
          ...input,
          body: { ...input.body, deadline: '2100-01-01T00:00:00.000Z' },
        })
      ).rejects.toThrow('NanoHost Harness already has an unsettled operation.');
      await expect(
        openNanoHostAgentSessionBinding(await fixtureHarnessWriter(db), {
          agentSessionCompatibilityKey: 'b'.repeat(64),
          agentSessionId: testEntityId('as', 'journal-conflicting-session'),
          agentSessionRuntimeBindingId: 'journal-conflicting-binding',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-1'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        })
      ).rejects.toThrow();
      expect(serializeFixtureAuthority(db).equals(before)).toBe(true);
      expect(harnessOperation(db)).toEqual({ operation: 'turn.start', state: 'queued' });
    } finally {
      db.sqlite.close();
    }
  });

  it('T3 retains the native receiver receipt across cold competing dispatch before Workspace consumption', async () => {
    let db = await openOpeningBindingDb('openkit-harness-unconsumed-receipt-');
    const root = db.dataRoot;
    try {
      await queueNanoHostHarnessOperation(db, {
        body: sessionOpenBody(),
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      const command = (await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      expect(command.operation).toBe('session.open');
      const result = {
        schemaVersion: 2 as const,
        harnessInstanceId: command.harnessInstanceId,
        operationId: command.operationId,
        sequence: command.sequence,
        disposition: 'succeeded' as const,
        body: {
          state: 'open',
          nativeHandleState: 'pending',
          nativeHandleDigest: null,
          maxActiveTurns: 1,
        },
      };
      // Commit only the real receiver boundary, then lose its reply before any Workspace consumer is called.
      expect(
        await settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result,
          timestamp: now,
        })
      ).toBe('settled');
      const receipt = readAdmittedTestNanoHost(db, (sqlite) =>
        sqlite
          .prepare(
            "SELECT result_json AS bytes, result_fingerprint AS fingerprint FROM harness_instance_records WHERE harness_instance_id = 'harness-1'"
          )
          .get()
      ) as { bytes: string; fingerprint: string };
      expect(JSON.parse(receipt.bytes)).toEqual(result);
      expect(receipt.fingerprint).toBe(createHash('sha256').update(receipt.bytes).digest('hex'));
      db.sqlite.close();
      db = openCoreDb(root);
      try {
        await queueNanoHostHarnessOperation(db, {
          body: {},
          harnessInstanceId: 'harness-1',
          operation: 'harness.drain',
          timestamp: now,
        });
      } catch (error) {
        // Refusal may happen at enqueue rather than dispatch, but must concern the unconsumed operation.
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/unsettled|consum|receipt|acknowledg/i);
      }
      const successor = await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      expect.soft(successor !== null).toBe(false);
      expect
        .soft(
          readAdmittedTestNanoHost(db, (sqlite) =>
            sqlite
              .prepare(
                "SELECT result_json AS bytes, result_fingerprint AS fingerprint FROM harness_instance_records WHERE harness_instance_id = 'harness-1'"
              )
              .get()
          )
        )
        .toEqual(receipt);
    } finally {
      if (db.sqlite.open) db.sqlite.close();
    }
  });

  it.each([true, false])(
    'retains a Codex collision refusal across cold read-back with warning=%s',
    async (withWarning) => {
      let db = await openOpeningBindingDb('openkit-harness-collision-refusal-');
      const root = db.dataRoot;
      try {
        await seedSubmittedAttempt(db);
        await queueNanoHostHarnessOperation(db, {
          body: concurrentTurnStartBody(1),
          harnessInstanceId: 'harness-1',
          operation: 'turn.start',
          timestamp: now,
        });
        const command = (await dispatchNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        }))!;
        const result = {
          schemaVersion: 2 as const,
          harnessInstanceId: command.harnessInstanceId,
          operationId: command.operationId,
          sequence: command.sequence,
          disposition: 'refused' as const,
          body: {
            reasonCode: 'dependency_failed',
            ...(withWarning
              ? {
                  diagnostics: [
                    {
                      code: 'native_config_collision',
                      message:
                        'Warning: an authored MCP entry conflicts with a protected OpenKit id. Rename the authored entry before retrying this Turn.',
                    },
                  ],
                }
              : {}),
          },
        };
        expect(
          await settleNanoHostHarnessOperation(db, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result,
            timestamp: now,
          })
        ).toBe('settled');
        const stored = readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite
            .prepare('SELECT result_json, result_fingerprint FROM harness_instance_records')
            .get()
        ) as { result_json: string; result_fingerprint: string };
        expect(JSON.parse(stored.result_json)).toEqual(result);
        expect(stored.result_fingerprint).toBe(
          createHash('sha256').update(stored.result_json).digest('hex')
        );
        await shutdownControlStoreWorkerClient();
        db.sqlite.close();
        db = openCoreDb(root);
        await openAdmittedTestNanoHost(db);
        await expect(
          settleNanoHostHarnessOperation(db, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result,
            timestamp: now,
          })
        ).resolves.toBe('replayed');
        expect(
          readAdmittedTestNanoHost(db, (sqlite) =>
            sqlite.prepare('SELECT result_json FROM harness_instance_records').get()
          )
        ).toEqual({ result_json: stored.result_json });
        if (withWarning) {
          await expect(
            settleNanoHostHarnessOperation(db, {
              sandboxIntegrationBindingRef: 'integration-binding-1',
              result: { ...result, body: { reasonCode: 'dependency_failed' } },
              timestamp: now,
            })
          ).rejects.toThrow(/replay|conflict/i);
        }
      } finally {
        if (db.sqlite.open) db.sqlite.close();
      }
    }
  );

  it('T4 lets an independent Workspace Harness progress without changing an unknown sibling', async () => {
    const db = await openActiveTurnDb('openkit-harness-unknown-sibling-');
    onTestFinished(() => rmSync(db.dataRoot, { recursive: true, force: true }));
    try {
      await queueNanoHostHarnessOperation(db, {
        body: { ...interruptBody(), purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      const command = (await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      await markNanoHostHarnessOperationUnknown(await fixtureHarnessWriter(db), {
        harnessBindingRef: 'harness-binding-1',
        operationId: command.operationId,
        timestamp: now,
      });
      const before = readAdmittedTestNanoHost(db, (sqlite) =>
        sqlite
          .prepare(
            "SELECT * FROM agent_session_runtime_bindings WHERE harness_instance_id = 'harness-1'"
          )
          .all()
      );
      expect(before).toHaveLength(1);
      await createTestHarnessOnReadySandbox(db, await fixtureHarnessWriter(db), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        maxActiveTurns: 1,
        harnessBindingRef: 'journal-sibling-harness-binding',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'journal-sibling-harness',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'journal-sibling-sandbox-binding',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'journal-sibling-integration',
        sandboxRuntimeId: 'journal-sibling-sandbox',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      const sibling = {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'journal-sibling-session'),
        agentSessionRuntimeBindingId: 'journal-sibling-session-binding',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'journal-sibling-harness',
        threadId: testEntityId('th', 'journal-sibling-thread'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'journal-sibling-workspace'),
      };
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(db), sibling);
      await queueNanoHostHarnessOperation(db, {
        body: {
          ...sessionOpenBody(),
          agentSessionId: sibling.agentSessionId,
          agentSessionRuntimeBindingId: sibling.agentSessionRuntimeBindingId,
          threadId: sibling.threadId,
          workspaceId: sibling.workspaceId,
        },
        harnessInstanceId: sibling.harnessInstanceId,
        operation: 'session.open',
        timestamp: now,
      });
      const delivered = (await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'journal-sibling-integration',
        now: () => now,
      }))!;
      expect(delivered.operation).toBe('session.open');
      expect(
        await settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'journal-sibling-integration',
          result: {
            schemaVersion: 2,
            harnessInstanceId: delivered.harnessInstanceId,
            operationId: delivered.operationId,
            sequence: delivered.sequence,
            disposition: 'succeeded',
            body: {
              state: 'open',
              nativeHandleState: 'pending',
              nativeHandleDigest: null,
              maxActiveTurns: 1,
            },
          },
          timestamp: now,
        })
      ).toBe('settled');
      expect(harnessOperation(db)).toEqual({ operation: 'turn.interrupt', state: 'unknown' });
      expect(
        readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite
            .prepare(
              "SELECT * FROM agent_session_runtime_bindings WHERE harness_instance_id = 'harness-1'"
            )
            .all()
        )
      ).toEqual(before);
      expect(
        readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite
            .prepare(
              "SELECT active_turn_count AS count FROM harness_instance_records WHERE harness_instance_id = 'harness-1'"
            )
            .get()
        )
      ).toEqual({ count: 1 });
      expect(
        readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite
            .prepare(
              "SELECT lifecycle_state AS state FROM agent_session_runtime_bindings WHERE harness_instance_id = 'journal-sibling-harness'"
            )
            .get()
        )
      ).toEqual({ state: 'open' });
    } finally {
      db.sqlite.close();
    }
  });

  it('T4 keeps unknown exclusion after an empty poll and a late interrupt acknowledgement', async () => {
    const db = await openActiveTurnDb('openkit-harness-unknown-exclusion-');
    onTestFinished(() => rmSync(db.dataRoot, { recursive: true, force: true }));
    try {
      await queueNanoHostHarnessOperation(db, {
        body: { ...interruptBody(), purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      const command = (await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      expect(command.operation).toBe('turn.interrupt');
      await markNanoHostHarnessOperationUnknown(await fixtureHarnessWriter(db), {
        harnessBindingRef: 'harness-binding-1',
        operationId: command.operationId,
        timestamp: now,
      });
      const before = readAdmittedTestNanoHost(db, (sqlite) =>
        sqlite.prepare('SELECT * FROM agent_session_runtime_bindings').all()
      );
      expect(before).toHaveLength(1);
      expect(
        await dispatchNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        })
      ).toBeNull();
      try {
        await settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          timestamp: now,
          result: {
            schemaVersion: 2,
            harnessInstanceId: command.harnessInstanceId,
            operationId: command.operationId,
            sequence: command.sequence,
            disposition: 'succeeded',
            body: { state: 'interrupted' },
          },
        });
      } catch (error) {
        // The old receiver refuses late results. A future bounded linked consumer may accept this acknowledgement, but cannot turn it into stop proof.
        expect(error).toMatchObject({
          message: 'NanoHost Harness result does not match the dispatched operation.',
        });
      }
      expect(harnessOperation(db)).toEqual({ operation: 'turn.interrupt', state: 'unknown' });
      expect(
        readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite.prepare('SELECT * FROM agent_session_runtime_bindings').all()
        )
      ).toEqual(before);
      expect(
        readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite.prepare('SELECT active_turn_count AS count FROM harness_instance_records').get()
        )
      ).toEqual({ count: 1 });
    } finally {
      db.sqlite.close();
    }
  });
});

describe('private NanoHost Harness records', () => {
  it.each(['harness', 'binding'] as const)(
    'rr-host-census-slots dual precondition: %s removal without original proof keeps the slot',
    async (entry) => {
      const sandboxRuntimeId = testEntityId('sbxi', `unproved-slot-${entry}`);
      const coreDb = await openOpeningBindingDb(
        `openkit-slot-proof-${entry}-`,
        undefined,
        undefined,
        sandboxRuntimeId
      );
      try {
        const read = () =>
          readAdmittedTestNanoHost(coreDb, (sqlite) => ({
            sandbox: sqlite
              .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
              .get(sandboxRuntimeId),
            harness: sqlite
              .prepare('SELECT * FROM harness_instance_records WHERE harness_instance_id=?')
              .get('harness-1'),
            binding: sqlite
              .prepare(
                'SELECT * FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id=?'
              )
              .get('agent-session-binding-1'),
          }));
        mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          beginSandboxStopInTransaction(sqlite, {
            sandboxRuntimeId,
            stopRequestId: 'local-drain-pin',
            timestamp: now,
          })
        );
        const before = read();
        expect(before.sandbox).toMatchObject({ lifecycle_state: 'closing' });
        expect(before.binding).toBeDefined();
        const result = mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          entry === 'harness'
            ? decideRemoveForHarness({ sqlite }, 'harness-1')
            : decideRemoveByBinding({ sqlite }, 'sandbox-binding-1')
        );
        expect(result).toBe('incomplete');
        expect(read()).toEqual(before);
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('publishes the complete Harness lifecycle through the native owner while Main is query-only', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-native-lifecycle-');
    const removalDb = await openOpeningBindingDb('openkit-harness-native-removal-');
    try {
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-2',
        harnessCompatibilityKey: 'e'.repeat(64),
        harnessInstanceId: 'harness-2',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        maxActiveTurns: 1,
        originPhysicalEpoch: physicalEpoch,
        runtimeTargetId: 'nanohost-a1',
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        timestamp: now,
      });
      const secondBinding = {
        agentSessionCompatibilityKey: 'c'.repeat(64),
        agentSessionId: testEntityId('as', 'native-owner-session-2'),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-2',
        threadId: testEntityId('th', 'native-owner-thread-2'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'native-owner-workspace-2'),
      };
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), secondBinding);
      await copyNanoHostMeasuredHarnessIdentity(await fixtureHarnessWriter(coreDb), {
        agentSessionRuntimeBindingId: secondBinding.agentSessionRuntimeBindingId,
        imageDigest: `sha256:${'f'.repeat(64)}`,
        timestamp: now,
      });
      await drainNanoHostHarnessAdmission(await fixtureHarnessWriter(coreDb), {
        harnessBindingRef: 'harness-binding-2',
        timestamp: now,
      });
      await drainNanoHostSandboxAdmission(await fixtureHarnessWriter(coreDb), {
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
      });
      await fenceNanoHostSandboxRuntime(await fixtureHarnessWriter(coreDb), {
        harnessBindingRef: 'harness-binding-2',
        timestamp: now,
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT lifecycle_state AS lifecycleState, health_state AS healthState,
                    drain_state AS drainState, cleanup_state AS cleanupState
             FROM sandbox_runtime_records WHERE sandbox_runtime_id = 'sandbox-runtime-1'`
            )
            .get()
        )
      ).toEqual({
        cleanupState: 'unknown',
        drainState: 'draining',
        healthState: 'unknown',
        lifecycleState: 'failed',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT harness_instance_id AS harnessInstanceId, lifecycle_state AS lifecycleState,
                    drain_state AS drainState FROM harness_instance_records ORDER BY harness_instance_id`
            )
            .all()
        )
      ).toEqual([
        { drainState: 'draining', harnessInstanceId: 'harness-1', lifecycleState: 'failed' },
        { drainState: 'draining', harnessInstanceId: 'harness-2', lifecycleState: 'failed' },
      ]);
      await removeNanoHostSandboxRuntimeForHarness(await fixtureHarnessWriter(coreDb), 'harness-2');
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 0 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM harness_instance_records').get()
        )
      ).toEqual({ count: 0 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM agent_session_runtime_bindings').get()
        )
      ).toEqual({ count: 0 });

      removalDb.sqlite.exec('PRAGMA query_only = ON');
      await removeNanoHostSandboxRuntimeByBinding(
        await fixtureHarnessWriter(removalDb),
        'sandbox-binding-1'
      );
      expect(
        readAdmittedTestNanoHost(removalDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 0 });
      expect(
        readAdmittedTestNanoHost(removalDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM harness_instance_records').get()
        )
      ).toEqual({ count: 0 });
    } finally {
      coreDb.sqlite.close();
      removalDb.sqlite.close();
    }
  });

  it('publishes queue, dispatch, settlement and consumption through the native owner while Main is query-only', async () => {
    const coreDb = await openActiveTurnDb('openkit-harness-native-operation-');
    try {
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      await queueNanoHostHarnessOperation(coreDb, {
        body: { ...interruptBody(), purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        now: () => now,
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });
      expect(command).not.toBeNull();
      expect(
        await settleNanoHostHarnessOperation(coreDb, {
          result: {
            body: { childState: 'running', state: 'interrupted' },
            disposition: 'succeeded',
            harnessInstanceId: command!.harnessInstanceId,
            operationId: command!.operationId,
            schemaVersion: 2,
            sequence: command!.sequence,
          },
          sandboxIntegrationBindingRef: 'integration-binding-1',
          timestamp: now,
        })
      ).toBe('settled');
      await acknowledgeTestExternalWorkspaceConsumer(coreDb, {
        harnessBindingRef: 'harness-binding-1',
        harnessInstanceId: 'harness-1',
        timestamp: now,
        turnId: testEntityId('tu', 'turn-1'),
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      expect(readFixtureWorkspaceConsumption(coreDb)).toMatchObject({
        harnessBindingRef: 'harness-binding-1',
        operationId: command!.operationId,
        sequence: command!.sequence,
      });
      expect(harnessOperation(coreDb)).toEqual({ operation: 'turn.interrupt', state: 'settled' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('publishes expiry and unknown cleanup through the native owner while Main is query-only', async () => {
    const unknownDb = await openActiveTurnDb('openkit-harness-native-unknown-');
    const expiryDb = await openOpeningBindingDb('openkit-harness-native-expiry-');
    try {
      unknownDb.sqlite.exec('PRAGMA query_only = ON');
      await queueNanoHostHarnessOperation(unknownDb, {
        body: { ...interruptBody(), purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(unknownDb, {
        now: () => now,
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });
      await markNanoHostHarnessOperationUnknown(await fixtureHarnessWriter(unknownDb), {
        harnessBindingRef: 'harness-binding-1',
        operationId: command!.operationId,
        timestamp: now,
      });
      expect(harnessOperation(unknownDb)).toEqual({
        operation: 'turn.interrupt',
        state: 'unknown',
      });

      expiryDb.sqlite.exec('PRAGMA query_only = ON');
      await queueNanoHostHarnessOperation(expiryDb, {
        body: {},
        harnessInstanceId: 'harness-1',
        operation: 'harness.drain',
        timestamp: now,
      });
      await expireNanoHostHarnessQueuedOperation(await fixtureHarnessWriter(expiryDb), {
        harnessBindingRef: 'harness-binding-1',
        timestamp: now,
      });
      expect(harnessOperation(expiryDb)).toEqual({ operation: 'harness.drain', state: 'unknown' });
      expect(
        readAdmittedTestNanoHost(expiryDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT lifecycle_state AS lifecycleState, drain_state AS drainState
             FROM harness_instance_records WHERE harness_instance_id = 'harness-1'`
            )
            .get()
        )
      ).toEqual({ drainState: 'draining', lifecycleState: 'failed' });
    } finally {
      unknownDb.sqlite.close();
      expiryDb.sqlite.close();
    }
  });

  it.each(['timer', 'expired-poll', 'dispatched'] as const)(
    'orders queued inspection expiry against %s in the admitted writer',
    async (winner) => {
      const core = await openActiveTurnDb('openkit-harness-inspection-expiry-');
      try {
        const receiver = { sandboxIntegrationBindingRef: 'integration-binding-1' };
        await queueNanoHostHarnessOperation(core, {
          body: { ...interruptBody(), purpose: 'interrupt' },
          harnessInstanceId: 'harness-1',
          operation: 'turn.interrupt',
          timestamp: now,
        });
        const command = (await dispatchNanoHostHarnessOperation(core, receiver))!;
        const predecessor = {
          ...receiver,
          result: {
            body: { childState: 'running', state: 'interrupted' },
            disposition: 'succeeded' as const,
            harnessInstanceId: 'harness-1',
            operationId: command.operationId,
            schemaVersion: 2 as const,
            sequence: command.sequence,
          },
          timestamp: now,
        };
        expect(await settleNanoHostHarnessOperation(core, predecessor)).toBe('settled');
        await consumeFixtureWorkspaceResult(core);
        const inspection = {
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.inspect' as const,
          timestamp: now,
        };
        const { operationId, sequence } = prepareNanoHostHarnessOperation(core, inspection).command;
        expect(await queueNanoHostHarnessOperation(core, inspection)).toBe(sequence);
        const expiry = new Date(Date.parse(now) + 300_000).toISOString();
        const expire = async (expectedSequence: number) =>
          expireNanoHostHarnessQueuedOperation(await fixtureHarnessWriter(core), {
            harnessBindingRef: 'harness-binding-1',
            timestamp: expiry,
            expectedInspection: { operationId, sequence: expectedSequence },
          });
        if (winner === 'dispatched') {
          expect(await dispatchNanoHostHarnessOperation(core, receiver)).toMatchObject({
            operationId,
            sequence,
          });
          await expect(expire(sequence)).rejects.toThrow('does not match a queued operation');
          expect(harnessOperation(core)).toEqual({
            operation: 'session.inspect',
            state: 'dispatched',
          });
          return;
        }
        const before = serializeFixtureAuthority(core);
        await expect(expire(sequence + 1)).rejects.toThrow('queued inspection changed');
        expect(serializeFixtureAuthority(core).equals(before)).toBe(true);
        if (winner === 'timer') await expire(sequence);
        else
          expect(
            await dispatchNanoHostHarnessOperation(core, { ...receiver, now: () => expiry })
          ).toBeNull();
        expect(harnessOperation(core)).toEqual({ operation: null, state: 'idle' });
        expect(await settleNanoHostHarnessOperation(core, predecessor)).toBe('replayed');
        expect(
          await queueNanoHostHarnessOperation(core, { ...inspection, timestamp: expiry })
        ).toBe(sequence);
        expect(
          await dispatchNanoHostHarnessOperation(core, { ...receiver, now: () => expiry })
        ).toMatchObject({ operationId, sequence });
      } finally {
        core.sqlite.close();
      }
    }
  );

  it('replays one committed settlement after its native acknowledgement is lost', async () => {
    const coreDb = await openActiveTurnDb('openkit-harness-native-settlement-loss-');
    const result = {
      body: { childState: 'running', state: 'interrupted' },
      disposition: 'succeeded' as const,
      harnessInstanceId: 'harness-1',
      operationId: '',
      schemaVersion: 2 as const,
      sequence: 0,
    };
    try {
      await queueNanoHostHarnessOperation(coreDb, {
        body: { ...interruptBody(), purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      const command = (await dispatchNanoHostHarnessOperation(coreDb, {
        now: () => now,
        sandboxIntegrationBindingRef: 'integration-binding-1',
      }))!;
      result.operationId = command.operationId;
      result.sequence = command.sequence;

      const emit = Worker.prototype.emit;
      let termination: Promise<number> | undefined;
      const replies = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
        this: Worker,
        event: string | symbol,
        ...args: unknown[]
      ) {
        const reply = args[0];
        if (
          termination === undefined &&
          event === 'message' &&
          typeof reply === 'object' &&
          reply !== null &&
          'operation' in reply &&
          reply.operation === 'nanohost-owner' &&
          'status' in reply &&
          reply.status === 'ok' &&
          'result' in reply &&
          typeof reply.result === 'object' &&
          reply.result !== null &&
          'kind' in reply.result &&
          reply.result.kind === 'harness-turn-lifecycle' &&
          'value' in reply.result &&
          reply.result.value === 'settled'
        ) {
          termination = this.terminate();
          return true;
        }
        return emit.call(this, event, ...args);
      });
      try {
        await expect(
          settleNanoHostHarnessOperation(coreDb, {
            result,
            sandboxIntegrationBindingRef: 'integration-binding-1',
            timestamp: now,
          })
        ).rejects.toMatchObject({ commit: 'unknown', name: ControlStoreWorkerError.name });
        expect(termination).toBeDefined();
        await termination;
      } finally {
        replies.mockRestore();
      }

      await shutdownControlStoreWorkerClient();
      // A fresh worker generation needs its Core opening as well as the Native owner.
      await openAdmittedTestNanoHost(coreDb);
      const retained = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT operation_id AS operationId, operation_sequence AS sequence, operation_state AS operationState,
                  result_json AS resultJson, result_fingerprint AS resultFingerprint
           FROM harness_instance_records WHERE harness_instance_id = 'harness-1'`
          )
          .get()
      );
      expect(retained).toMatchObject({
        operationId: command.operationId,
        operationState: 'settled',
        sequence: command.sequence,
      });

      expect(
        await settleNanoHostHarnessOperation(coreDb, {
          result,
          sandboxIntegrationBindingRef: 'integration-binding-1',
          timestamp: now,
        })
      ).toBe('replayed');
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT operation_id AS operationId, operation_sequence AS sequence, operation_state AS operationState,
                    result_json AS resultJson, result_fingerprint AS resultFingerprint
             FROM harness_instance_records WHERE harness_instance_id = 'harness-1'`
            )
            .get()
        )
      ).toEqual(retained);
      expect(
        await dispatchNanoHostHarnessOperation(coreDb, {
          now: () => now,
          sandboxIntegrationBindingRef: 'integration-binding-1',
        })
      ).toBeNull();
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('preserves historical command bytes and native correlation across cold dispatch', async () => {
    const nativeEnvironment = { a: 'e\u0301', Z: '\u00e9' };
    const identities = {
      agentSessionId: 'as_01a17954-0338-78b0-9e29-db2975371867',
      threadId: 'th_01a17954-0338-7ad5-a6c8-bef8d9e81e8a',
      workspaceId: 'ws_01a17954-0338-79ca-9b0a-47bc7cb51cdc',
    };
    let coreDb = await openOpeningBindingDb(
      'openkit-harness-historical-command-',
      {
        agentId: 'fixture-native-environment',
        defaultsDigest: `sha256:${'a'.repeat(64)}`,
        imageDigest: `sha256:${'f'.repeat(64)}`,
        values: nativeEnvironment,
      },
      identities
    );
    try {
      const credentials = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
      const input = {
        body: { ...sessionOpenBody(), ...identities, nativeEnvironment },
        harnessInstanceId: 'harness-1',
        operation: 'session.open' as const,
        timestamp: now,
      };
      const prepared = prepareNanoHostHarnessOperation(coreDb, {
        ...input,
        loopbackCredential: () => credentials.shift()!.toString('base64url'),
      });
      await queueNanoHostHarnessOperation(coreDb, { ...input, prepared });
      // Captured from this owner's real producer at 4a8a9d649; mixed-case names distinguish the old encoding.
      const historical = {
        bytes:
          '{"adapterId":"codex","agentSessionCompatibilityKey":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",' +
          '"agentSessionId":"as_01a17954-0338-78b0-9e29-db2975371867","agentSessionRuntimeBindingId":"agent-session-binding-1",' +
          '"capabilityLoopbackCredentialHash":"6c1d63bbdab437c54368cbbd8886a886a79ad977297e265eebf1f5f5f01533b9",' +
          '"effectiveSetupGeneration":1,"inferenceLoopbackCredentialHash":"56d5fa7333f6d747db42c239407e5da4c32f4c79f35d092b134fd35a402d9c5c",' +
          '"nativeEnvironment":{"a":"e\u0301","Z":"\u00e9"},"resume":null,' +
          '"threadId":"th_01a17954-0338-7ad5-a6c8-bef8d9e81e8a","workspaceId":"ws_01a17954-0338-79ca-9b0a-47bc7cb51cdc"}',
        fingerprint: 'c5ccabf7580bd70076cc2fde82da22f9c611c20926926b1ff671aaaf02051b2a',
        operationId: '658ec7b38c0c7517df4007d9a0a2aa65782a736aaf3b969c916eefd6530ec4b5',
        sequence: 0,
      };
      // Owner-module retained-state injection follows valid owner setup; new producers may use a new encoding.
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare(
            `UPDATE harness_instance_records
           SET command_body_json = ?, command_fingerprint = ?, operation_id = ?
           WHERE harness_instance_id = 'harness-1'`
          )
          .run(historical.bytes, historical.fingerprint, historical.operationId);
      });
      const readCommand = () =>
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT command_body_json AS bytes, command_fingerprint AS fingerprint,
                    operation_id AS operationId, operation_sequence AS sequence
             FROM harness_instance_records WHERE harness_instance_id = 'harness-1'`
            )
            .get()
        );
      const root = coreDb.dataRoot;
      coreDb.sqlite.close();
      coreDb = openCoreDb(root);
      // Schema Evolution, Canonical Structured Values And Exact Bytes binds the original raw proof.
      expect(readCommand()).toEqual(historical);
      expect(createHash('sha256').update(historical.bytes).digest('hex')).toBe(
        historical.fingerprint
      );
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare('UPDATE harness_instance_records SET command_body_json = ?')
          .run(`${historical.bytes}\n`);
      });
      await expect(
        dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        })
      ).rejects.toThrow(/corrupt|fingerprint/);
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare('UPDATE harness_instance_records SET command_body_json = ?')
          .run(historical.bytes);
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      // NanoHost acceptance predicate 46 preserves the already recorded operation identity and sequence.
      expect(command).toEqual({
        body: JSON.parse(historical.bytes),
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        operationId: historical.operationId,
        schemaVersion: 2,
        sequence: historical.sequence,
      });
      expect(readCommand()).toEqual(historical);
      const result = {
        body: {
          maxActiveTurns: 1,
          nativeHandleDigest: null,
          nativeHandleState: 'pending',
          state: 'open',
        },
        disposition: 'succeeded',
        harnessInstanceId: 'harness-1',
        operationId: historical.operationId,
        schemaVersion: 2,
        sequence: historical.sequence,
      } as const;
      const settle = async () =>
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result,
          timestamp: now,
        });
      expect(await settle()).toBe('settled');
      const receipt = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            'SELECT result_json AS bytes, result_fingerprint AS fingerprint FROM harness_instance_records'
          )
          .get()
      ) as { bytes: string; fingerprint: string };
      coreDb.sqlite.close();
      coreDb = openCoreDb(root);
      expect(await settle()).toBe('replayed');
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT result_json AS bytes, result_fingerprint AS fingerprint FROM harness_instance_records'
            )
            .get()
        )
      ).toEqual(receipt);
      expect(readCommand()).toEqual(historical);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('logs only fixed slow-stage fields at the 100 ms boundary', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-slow-stage-');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(110);
    const input = {
      body: sessionOpenBody(),
      harnessInstanceId: 'harness-1',
      operation: 'session.open' as const,
      timestamp: now,
      diagnosticCanary: 'private-content /private/path token-canary',
    };
    try {
      expect(await queueNanoHostHarnessOperation(coreDb, input)).toBe(0);
      expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String));
      const record = JSON.parse(log.mock.calls[0]![0] as string);
      expect(record).toEqual({
        stage: 'harness-enqueue',
        durationMs: 100,
        timestamp: expect.any(String),
        harnessInstanceId: 'harness-1',
      });
      expect(Number.isFinite(Date.parse(record.timestamp))).toBe(true);

      log.mockClear();
      clock.mockReturnValueOnce(0).mockReturnValueOnce(99.999);
      await expect(queueNanoHostHarnessOperation(coreDb, input)).rejects.toThrow(
        'unsettled operation'
      );
      expect(log).not.toHaveBeenCalled();

      clock.mockReturnValueOnce(0).mockReturnValueOnce(100);
      log.mockImplementation(() => {
        throw new Error('diagnostic-sink-canary');
      });
      await expect(queueNanoHostHarnessOperation(coreDb, input)).rejects.toThrow(
        'unsettled operation'
      );
    } finally {
      clock.mockRestore();
      log.mockRestore();
      coreDb.sqlite.close();
    }
  });

  it('refuses an unknown Harness format before decoding or replacing its command', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-format-');
    try {
      await queueNanoHostHarnessOperation(coreDb, {
        body: sessionOpenBody(),
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite.exec(
          "UPDATE harness_instance_records SET schema_version = 2, command_body_json = '{'"
        );
      });
      const before = serializeFixtureAuthority(coreDb);
      await expect(
        dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        })
      ).rejects.toThrow('Unsupported retained record format.');
      await expectHarnessPreparationRefusal(
        coreDb,
        {
          body: {},
          harnessInstanceId: 'harness-1',
          operation: 'harness.drain',
          timestamp: now,
        },
        'Unsupported retained record format.'
      );
      await expect(
        drainNanoHostHarnessAdmission(await fixtureHarnessWriter(coreDb), {
          harnessBindingRef: 'harness-binding-1',
          timestamp: now,
        })
      ).rejects.toThrow('Unsupported retained record format.');
      expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('refuses an unknown AgentSession binding before decoding environment or granting reuse', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-binding-format-');
    try {
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite.exec(
          "UPDATE agent_session_runtime_bindings SET schema_version = 2, native_environment_json = '{'"
        );
      });
      const before = serializeFixtureAuthority(coreDb);
      await expectHarnessPreparationRefusal(
        coreDb,
        {
          body: sessionOpenBody(),
          harnessInstanceId: 'harness-1',
          operation: 'session.open',
          timestamp: now,
        },
        'Unsupported retained record format.'
      );
      expect(() =>
        readAdmittedTestNanoHostRefusing(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding(
            { sqlite },
            {
              workspaceId: testEntityId('ws', 'workspace-1'),
              threadId: testEntityId('th', 'thread-1'),
            }
          )
        )
      ).toThrow('Unsupported retained record format.');
      await expect(
        copyNanoHostMeasuredHarnessIdentity(await fixtureHarnessWriter(coreDb), {
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          imageDigest: `sha256:${'f'.repeat(64)}`,
          timestamp: now,
        })
      ).rejects.toThrow('Unsupported retained record format.');
      expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([20, 8])(
    'runs %i Thread-bound Turns in one Harness and releases only the inspected sibling',
    async (bound) => {
      const coreDb = await openActiveTurnDb(`bound-${bound}-thread-turns-`, bound);
      try {
        // Test the active bound separately from the independent open-resident bound.
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare('UPDATE harness_instance_records SET max_open_sessions = ?')
            .run(bound + 1);
        });
        for (let index = 2; index <= bound + 1; index += 1) {
          await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
            agentSessionCompatibilityKey: 'b'.repeat(64),
            agentSessionId: testEntityId('as', `agent-session-${index}`),
            agentSessionRuntimeBindingId: `agent-session-binding-${index}`,
            effectiveSetupGeneration: 1,
            harnessInstanceId: 'harness-1',
            threadId: testEntityId('th', `thread-${index}`),
            timestamp: now,
            workspaceId: testEntityId('ws', 'workspace-1'),
          });
          await seedSubmittedAttempt(coreDb, index);
          const start = {
            body: concurrentTurnStartBody(index),
            harnessInstanceId: 'harness-1',
            operation: 'turn.start',
            timestamp: now,
          } as const;
          if (index === bound + 1) {
            await expectHarnessPreparationRefusal(
              coreDb,
              start,
              'active-Turn capacity is exhausted'
            );
            break;
          }
          const sequence = await queueNanoHostHarnessOperation(coreDb, start);
          const command = (await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            now: () => now,
          }))!;
          expect(sequence).toBe(command.sequence);
          await settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            timestamp: now,
            result: {
              schemaVersion: 2,
              harnessInstanceId: 'harness-1',
              operationId: command.operationId,
              sequence: command.sequence,
              disposition: 'succeeded',
              body: { state: 'started', nativeHandleState: 'pending', nativeHandleDigest: null },
            },
          });
          await consumeFixtureWorkspaceResult(coreDb, index);
        }
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT active_turn_count AS count FROM harness_instance_records').get()
          )
        ).toEqual({ count: bound });
        // The last start belongs to the final sibling, not the addressed Thread 1.
        await queueNanoHostHarnessOperation(coreDb, {
          body: { ...interruptBody(), purpose: 'interrupt' },
          harnessInstanceId: 'harness-1',
          operation: 'turn.interrupt',
          timestamp: now,
        });
        const interrupted = (await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        }))!;
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          timestamp: now,
          result: {
            schemaVersion: 2,
            harnessInstanceId: 'harness-1',
            operationId: interrupted.operationId,
            sequence: interrupted.sequence,
            disposition: 'succeeded',
            body: { state: 'interrupted' },
          },
        });
        await consumeFixtureWorkspaceResult(coreDb);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT active_turn_count AS count FROM harness_instance_records').get()
          )
        ).toEqual({ count: bound });
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.inspect',
          timestamp: now,
        });
        const inspection = (await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        }))!;
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          timestamp: now,
          result: {
            schemaVersion: 2,
            harnessInstanceId: 'harness-1',
            operationId: inspection.operationId,
            sequence: inspection.sequence,
            disposition: 'succeeded',
            body: {
              state: 'open',
              childState: 'running',
              cleanupState: 'clean',
              nativeHandleState: 'ready',
              nativeHandleDigest: 'c'.repeat(64),
            },
          },
        });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT active_turn_count AS count FROM harness_instance_records').get()
          )
        ).toEqual({ count: bound - 1 });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                "SELECT COUNT(*) AS count FROM agent_session_runtime_bindings WHERE lifecycle_state = 'active'"
              )
              .get()
          )
        ).toEqual({ count: bound - 1 });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT current_attempt_id AS attempt FROM agent_session_runtime_bindings WHERE agent_session_id = ?'
              )
              .get(testEntityId('as', `agent-session-${bound}`))
          )
        ).toEqual({ attempt: testEntityId('attempt', `lease-${bound}`) });
      } finally {
        coreDb.sqlite.close();
      }
    },
    60_000
  );

  it('admits idle sibling continuity and keeps exact live-attempt refusal', async () => {
    const coreDb = await openActiveTurnDb('openkit-harness-idle-sibling-');
    try {
      const scope = {
        agentSessionId: testEntityId('as', 'agent-session-2'),
        threadId: testEntityId('th', 'thread-2'),
        workspaceId: testEntityId('ws', 'workspace-1'),
      };
      const binding = {
        ...scope,
        agentSessionCompatibilityKey: deriveNanoHostAgentSessionCompatibilityKey({
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessCompatibilityKey: 'd'.repeat(64),
          sessionCompatibilityKey: `sha256:${'b'.repeat(64)}`,
          threadId: scope.threadId,
        }),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        timestamp: now,
      };
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), binding);
      const { harnessInstanceId, timestamp, ...openBinding } = binding;
      await queueNanoHostHarnessOperation(coreDb, {
        body: { ...sessionOpenBody(), ...openBinding },
        harnessInstanceId,
        operation: 'session.open',
        timestamp,
      });
      const command = (await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      const ready = { nativeHandleState: 'ready', nativeHandleDigest: 'c'.repeat(64) };
      await settleNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        timestamp,
        result: {
          schemaVersion: 2,
          harnessInstanceId,
          operationId: command.operationId,
          sequence: command.sequence,
          disposition: 'succeeded',
          body: { state: 'open', maxActiveTurns: 1, ...ready },
        },
      });
      // Deliberate count fault: exact live-attempt refusal must remain independent.
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite.exec('UPDATE harness_instance_records SET active_turn_count = 0');
      });
      const active = {
        ...scope,
        agentSessionId: testEntityId('as', 'agent-session-1'),
        threadId: testEntityId('th', 'thread-1'),
      };
      expect(() => inspectNanoHostAgentSessionContinuity(coreDb, active)).toThrow();
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite.exec('UPDATE harness_instance_records SET active_turn_count = 1');
      });
      expect(
        inspectNanoHostAgentSessionContinuity(coreDb, {
          ...scope,
          agentSessionCompatibilityKey: `sha256:${'b'.repeat(64)}`,
        })
      ).toMatchObject({ reusable: true });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('reserves the shared Sandbox bound while another runtime Harness start is still queued', async () => {
    const coreDb = await openActiveTurnDb('cross-harness-queued-capacity-', 2);
    try {
      await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
        maxActiveTurns: 2,
        adapterId: 'pi',
        adapterVersion: '1.4.0',
        harnessBindingRef: 'harness-binding-2',
        harnessCompatibilityKey: 'c'.repeat(64),
        harnessInstanceId: 'harness-2',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      for (const index of [2, 3]) {
        await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'b'.repeat(64),
          agentSessionId: testEntityId('as', `agent-session-${index}`),
          agentSessionRuntimeBindingId: `agent-session-binding-${index}`,
          effectiveSetupGeneration: 1,
          harnessInstanceId: index === 2 ? 'harness-2' : 'harness-1',
          threadId: testEntityId('th', `thread-${index}`),
          workspaceId: testEntityId('ws', 'workspace-1'),
          timestamp: now,
        });
        await seedSubmittedAttempt(coreDb, index);
      }
      expect(
        await queueNanoHostHarnessOperation(coreDb, {
          body: concurrentTurnStartBody(2),
          harnessInstanceId: 'harness-2',
          operation: 'turn.start',
          timestamp: now,
        })
      ).toBe(0);
      const thirdInput = {
        body: concurrentTurnStartBody(3),
        harnessInstanceId: 'harness-1',
        operation: 'turn.start',
        timestamp: now,
      } as const;
      await expectHarnessPreparationRefusal(
        coreDb,
        thirdInput,
        'Sandbox active-Turn capacity is exhausted'
      );
      expect(harnessOperation(coreDb)).toEqual({ operation: 'turn.start', state: 'settled' });
      const second = (await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      expect(second.harnessInstanceId).toBe('harness-2');
      await expectHarnessPreparationRefusal(
        coreDb,
        thirdInput,
        'Sandbox active-Turn capacity is exhausted'
      );
      await settleNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        timestamp: now,
        result: {
          schemaVersion: 2,
          harnessInstanceId: 'harness-2',
          operationId: second.operationId,
          sequence: second.sequence,
          disposition: 'succeeded',
          body: { state: 'started', nativeHandleState: 'pending', nativeHandleDigest: null },
        },
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT SUM(active_turn_count) AS active FROM harness_instance_records')
            .get()
        )
      ).toEqual({ active: 2 });
      await expectHarnessPreparationRefusal(
        coreDb,
        thirdInput,
        'Sandbox active-Turn capacity is exhausted'
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('admits a positive aggregate Sandbox active-Turn bound above one', async () => {
    const coreDb = await openOpeningBindingDb('sandbox-concurrent-capacity-');
    try {
      expect(() =>
        mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.exec('UPDATE sandbox_runtime_records SET max_active_turns = 8')
        )
      ).not.toThrow();
      expect(() =>
        mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.exec('UPDATE sandbox_runtime_records SET max_active_turns = 0')
        )
      ).toThrow();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('carries the exact Core attempt id in the unchanged private leaseId field for start and interrupt', async () => {
    const coreDb = await openActiveTurnDb('route-b-attempt-wire-');
    try {
      const table = coreDb.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_execution_attempts'"
        )
        .get();
      const rows = table
        ? (coreDb.sqlite
            .prepare('SELECT * FROM scheduler_execution_attempts WHERE turn_id = ?')
            .all(testEntityId('tu', 'turn-1')) as Record<string, unknown>[])
        : [];
      expect(rows).toHaveLength(1);
      const attemptId = rows[0]!.attempt_id;
      const started = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            "SELECT command_body_json AS body FROM harness_instance_records WHERE operation = 'turn.start'"
          )
          .get()
      ) as { body: string };
      expect(JSON.parse(started.body)).toMatchObject({
        leaseId: attemptId,
        turnId: testEntityId('tu', 'turn-1'),
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT current_attempt_id AS currentAttemptId,
        current_turn_id AS currentTurnId, lifecycle_state AS lifecycleState
        FROM agent_session_runtime_bindings WHERE agent_session_id = ?`)
            .get(testEntityId('as', 'agent-session-1'))
        )
      ).toEqual({
        currentAttemptId: attemptId,
        currentTurnId: testEntityId('tu', 'turn-1'),
        lifecycleState: 'active',
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: { ...interruptBody(), leaseId: attemptId, purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      const interrupted = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      expect(interrupted!.body).toMatchObject({
        leaseId: attemptId,
        turnId: testEntityId('tu', 'turn-1'),
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM harness_instance_records').get()
        )
      ).toEqual({ count: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 1 });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('admits only workspace materialization startup failures at session open', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-open-refusal-')));
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });

      await queueNanoHostHarnessOperation(coreDb, {
        body: {
          adapterId: 'codex',
          agentSessionCompatibilityKey: 'b'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          effectiveSetupGeneration: 1,
          resume: null,
          threadId: testEntityId('th', 'thread-1'),
          workspaceId: testEntityId('ws', 'workspace-1'),
        },
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      const command = (await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      const result = {
        body: {
          reasonCode: 'dependency_failed',
          startupFailure: {
            stage: 'workspace_materialization',
            reason: 'git_fetch_http_refused',
            explanation: {
              code: 'git_fetch_http_refused',
              stage: 'workspace_materialization',
              operation: 'git.fetch',
              dependency: 'git_remote',
              producer: 'worker-shim',
              observedAt: '2026-09-22T00:00:00.000Z',
              basis: 'direct_observation',
              subprocess: 'exit',
              httpStatus: 403,
              enforcement: 'unavailable',
              evidence: { availability: 'partial', outputTruncated: false },
            },
          },
        },
        disposition: 'refused' as const,
        harnessInstanceId: 'harness-1',
        operationId: command.operationId,
        schemaVersion: 2 as const,
        sequence: command.sequence,
      };
      const settle = async (body: Record<string, unknown>) =>
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: { ...result, body },
          timestamp: now,
        });
      await expect(
        settle({ ...result.body, startupFailure: { stage: 'runtime_supply', reason: 'failed' } })
      ).rejects.toThrow('startup failure is invalid');
      await expect(settle({ ...result.body, reasonCode: 'busy' })).rejects.toThrow(
        'startup failure is invalid'
      );
      await expect(
        settle({
          ...result.body,
          note: 'ignored',
          startupFailure: {
            ...result.body.startupFailure,
            note: 'ignored',
            explanation: {
              ...result.body.startupFailure.explanation,
              note: 'ignored',
              evidence: { ...result.body.startupFailure.explanation.evidence, note: 'ignored' },
            },
          },
        })
      ).resolves.toBe('settled');
      const stored = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite.prepare('SELECT result_json, result_fingerprint FROM harness_instance_records').get()
      ) as { result_json: string; result_fingerprint: string };
      expect(JSON.parse(stored.result_json)).toEqual(result);
      expect(stored.result_fingerprint).toBe(
        createHash('sha256').update(stored.result_json).digest('hex')
      );
      await expect(settle(result.body)).resolves.toBe('replayed');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('retains three compatibility-keyed Harnesses and refuses a new Harness after exact Sandbox drain', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-multi-harness-records-')));
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      for (const [adapterId, adapterVersion, harnessInstanceId, compatibilityKey] of [
        ['codex', '0.153.4', 'harness-codex', 'b'.repeat(64)],
        ['opencode', '1.18.1', 'harness-opencode', 'c'.repeat(64)],
        ['pi', '0.85.1', 'harness-pi', 'd'.repeat(64)],
      ] as const) {
        await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
          adapterId,
          adapterVersion,
          harnessBindingRef: `binding-${harnessInstanceId}`,
          harnessCompatibilityKey: compatibilityKey,
          harnessInstanceId,
          imageDigest: `sha256:${'f'.repeat(64)}`,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef: 'sandbox-binding-shared',
          sandboxCompatibilityKey: 'a'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-shared',
          sandboxRuntimeId: 'sandbox-runtime-shared',
          runtimeTargetId: 'nanohost-a1',
          timestamp: now,
        });
      }

      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT adapter_id AS adapterId, harness_compatibility_key AS harnessCompatibilityKey FROM harness_instance_records ORDER BY adapter_id'
            )
            .all()
        )
      ).toEqual([
        { adapterId: 'codex', harnessCompatibilityKey: 'b'.repeat(64) },
        { adapterId: 'opencode', harnessCompatibilityKey: 'c'.repeat(64) },
        { adapterId: 'pi', harnessCompatibilityKey: 'd'.repeat(64) },
      ]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT adapter_id AS adapterId, capabilities_json AS capabilities FROM harness_instance_records ORDER BY adapter_id'
            )
            .all()
        )
      ).toEqual([
        // Every resident binding follows one lifecycle, so no adapter carries a continuity mode.
        { adapterId: 'codex', capabilities: '[]' },
        { adapterId: 'opencode', capabilities: '[]' },
        { adapterId: 'pi', capabilities: '[]' },
      ]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT COUNT(h.harness_instance_id) AS count,
          s.max_harnesses AS maxHarnesses FROM sandbox_runtime_records s
          JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
          WHERE s.sandbox_runtime_id = ?`)
            .get('sandbox-runtime-shared')
        )
      ).toEqual({ count: 3, maxHarnesses: 8 });
      const readyTarget = () =>
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT ready, fresh_empty AS freshEmpty,
        predecessor_fenced AS predecessorFenced, physical_epoch AS physicalEpoch
        FROM nanohost_runtime_targets WHERE target_id = ?`)
            .get('nanohost-a1')
        );
      expect(readyTarget()).toEqual({
        ready: 1,
        freshEmpty: 1,
        predecessorFenced: 1,
        physicalEpoch,
      });
      // Sandbox termination stops admission across the Integration, including a new Harness.
      await drainNanoHostSandboxAdmission(await fixtureHarnessWriter(coreDb), {
        sandboxBindingRef: 'sandbox-binding-shared',
        originPhysicalEpoch: physicalEpoch,
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT lifecycle_state AS lifecycleState,
        health_state AS healthState, drain_state AS drainState, cleanup_state AS cleanupState
        FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
            .get('sandbox-runtime-shared')
        )
      ).toEqual({
        lifecycleState: 'open',
        healthState: 'ready',
        drainState: 'draining',
        cleanupState: 'clean',
      });
      const before = serializeFixtureAuthority(coreDb);
      await expect(
        createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
          adapterId: 'codex',
          adapterVersion: '0.153.5',
          harnessBindingRef: 'binding-harness-late',
          harnessCompatibilityKey: '9'.repeat(64),
          harnessInstanceId: 'harness-late',
          imageDigest: `sha256:${'f'.repeat(64)}`,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef: 'sandbox-binding-shared',
          sandboxCompatibilityKey: 'a'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-shared',
          sandboxRuntimeId: 'sandbox-runtime-shared',
          runtimeTargetId: 'nanohost-a1',
          timestamp: now,
        })
      ).rejects.toThrow();
      expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
      expect(readyTarget()).toEqual({
        ready: 1,
        freshEmpty: 1,
        predecessorFenced: 1,
        physicalEpoch,
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['codex', 'pi', 'opencode', 'deepseek'])(
    'keys %s native continuity by its opaque adapter identity',
    (adapterId) => {
      const input = {
        adapterId,
        adapterVersion: 'fixture-version',
        harnessCompatibilityKey: 'b'.repeat(64),
        sessionCompatibilityKey: `sha256:${'c'.repeat(64)}`,
        threadId: testEntityId('th', 'thread-mode-fixture'),
      };
      const expected = createHash('sha256')
        .update(
          JSON.stringify({
            nativeConversation: {
              adapterId,
              adapterVersion: input.adapterVersion,
              harnessCompatibilityKey: input.harnessCompatibilityKey,
            },
            sessionCompatibilityKey: input.sessionCompatibilityKey,
            threadId: input.threadId,
          })
        )
        .digest('hex');
      expect(deriveNanoHostAgentSessionCompatibilityKey(input)).toBe(expected);
    }
  );

  it('expires a never-polled command from its enqueue time and never delivers it late', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-enqueue-budget-')));
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-expiry',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-expiry',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-expiry',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-expiry',
        sandboxRuntimeId: 'sandbox-runtime-expiry',
        runtimeTargetId: 'nanohost-a1',
        timestamp: '2026-08-21T00:00:00.000Z',
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: {},
        harnessInstanceId: 'harness-expiry',
        operation: 'harness.drain',
        timestamp: '2026-08-21T00:00:01.000Z',
      });
      expect(
        await dispatchNanoHostHarnessOperation(coreDb, {
          now: () => '2026-08-21T00:05:01.000Z',
          sandboxIntegrationBindingRef: 'integration-binding-expiry',
        })
      ).toBeNull();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT operation_state AS operationState, lifecycle_state AS lifecycleState FROM harness_instance_records WHERE harness_instance_id = ?'
            )
            .get('harness-expiry')
        )
      ).toEqual({ lifecycleState: 'failed', operationState: 'unknown' });
      expect(
        await dispatchNanoHostHarnessOperation(coreDb, {
          now: () => '2026-08-21T00:05:02.000Z',
          sandboxIntegrationBindingRef: 'integration-binding-expiry',
        })
      ).toBeNull();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('refuses Sandbox publication when the pre-effect physical Epoch is no longer current', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-sandbox-epoch-race-')));
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      // The publication is the subject. Install the successor witness before offering the old Epoch.
      mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare(`UPDATE nanohost_runtime_targets
            SET connection_generation = connection_generation + 1, physical_epoch = ?, observed_at = ?
            WHERE target_id = ?`)
          .run('f'.repeat(64), '2098-08-21T00:00:02.000Z', 'nanohost-a1');
      });
      await expect(
        createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessBindingRef: 'harness-binding-old-epoch',
          harnessCompatibilityKey: 'd'.repeat(64),
          harnessInstanceId: 'harness-old-epoch',
          imageDigest: `sha256:${'f'.repeat(64)}`,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef: 'sandbox-binding-old-epoch',
          sandboxCompatibilityKey: 'a'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-old-epoch',
          sandboxRuntimeId: 'sandbox-runtime-old-epoch',
          runtimeTargetId: 'nanohost-a1',
          timestamp: '2098-08-21T00:00:03.000Z',
        })
      ).rejects.toThrow(/publication physical Epoch is not current/i);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 0 });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps v1 Harness and AgentSession projections distinct from Sandbox and Turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-harness-records-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const coreDb = openCoreDb(root);
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT schema_version AS schemaVersion FROM harness_instance_records')
            .get()
        )
      ).toEqual({ schemaVersion: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT schema_version AS schemaVersion FROM agent_session_runtime_bindings')
            .get()
        )
      ).toEqual({ schemaVersion: 1 });
      await expect
        .soft(
          openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
            agentSessionCompatibilityKey: 'c'.repeat(64),
            agentSessionId: testEntityId('as', 'agent-session-same-thread'),
            agentSessionRuntimeBindingId: 'agent-session-binding-same-thread',
            effectiveSetupGeneration: 1,
            harnessInstanceId: 'harness-1',
            threadId: testEntityId('th', 'thread-1'),
            timestamp: now,
            workspaceId: testEntityId('ws', 'workspace-1'),
          })
        )
        .rejects.toThrow();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding(
            { sqlite },
            {
              threadId: testEntityId('th', 'thread-1'),
              workspaceId: testEntityId('ws', 'workspace-1'),
            }
          )
        )
      ).toEqual({ agentSessionId: testEntityId('as', 'agent-session-1') });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding(
            { sqlite },
            {
              threadId: testEntityId('th', 'thread-missing'),
              workspaceId: testEntityId('ws', 'workspace-1'),
            }
          )
        )
      ).toBeNull();
      expect
        .soft(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT agent_session_id FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ?'
              )
              .get('agent-session-binding-same-thread')
          )
        )
        .toBeUndefined();
      await expect(
        openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'c'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-2'),
          agentSessionRuntimeBindingId: 'agent-session-binding-2',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-2'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        })
      ).resolves.toBeUndefined();

      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sandbox_runtime_records', 'harness_instance_records', 'agent_session_runtime_bindings') ORDER BY name"
            )
            .all()
        )
      ).toEqual([
        { name: 'agent_session_runtime_bindings' },
        { name: 'harness_instance_records' },
        { name: 'sandbox_runtime_records' },
      ]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT open_session_count AS openSessionCount, max_active_turns AS maxActiveTurns FROM harness_instance_records'
            )
            .get()
        )
      ).toEqual({ maxActiveTurns: 20, openSessionCount: 2 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT agent_session_id AS agentSessionId, native_handle_state AS nativeHandleState FROM agent_session_runtime_bindings ORDER BY agent_session_id'
            )
            .all()
        )
      ).toEqual([
        { agentSessionId: testEntityId('as', 'agent-session-1'), nativeHandleState: 'pending' },
        { agentSessionId: testEntityId('as', 'agent-session-2'), nativeHandleState: 'pending' },
      ]);
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tu_00000000-0000-72f1-bbf1-0357e359bf5e'"
          )
          .get()
      ).toBeUndefined();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['closed', 'failed'] as const)(
    'keeps an unproved %s native inspect on the Thread uniqueness selector',
    async (state) => {
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-unproved-inspect-')));
      try {
        applyMigrations(coreDb);
        await seedRuntimeTarget(coreDb);
        await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessBindingRef: 'harness-binding-1',
          harnessCompatibilityKey: 'd'.repeat(64),
          harnessInstanceId: 'harness-1',
          imageDigest: `sha256:${'f'.repeat(64)}`,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef: 'sandbox-binding-1',
          sandboxCompatibilityKey: 'a'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-1',
          sandboxRuntimeId: 'sandbox-runtime-1',
          runtimeTargetId: 'nanohost-a1',
          timestamp: now,
        });
        await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'b'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-1'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        });
        await seedSubmittedAttempt(coreDb);
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            aepRef: 'sandbox://aep/1',
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
            contextPackageId: 'context-package-1',
            contextRef: 'sandbox://context/1',
            deadline: submissionDeadline,
            leaseId: testEntityId('attempt', 'lease-1'),
            packageSnapshotId: 'package-snapshot-1',
            threadId: testEntityId('th', 'thread-1'),
            turnId: testEntityId('tu', 'turn-1'),
            turnSequence: 0,
            workspaceId: testEntityId('ws', 'workspace-1'),
          },
          harnessInstanceId: 'harness-1',
          operation: 'turn.start',
          timestamp: now,
        });
        const started = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
        });
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: {
            body: { nativeHandleDigest: null, nativeHandleState: 'pending', state: 'started' },
            disposition: 'succeeded',
            harnessInstanceId: 'harness-1',
            operationId: started!.operationId,
            schemaVersion: 2,
            sequence: 0,
          },
          timestamp: now,
        });
        await consumeFixtureWorkspaceResult(coreDb);
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.inspect',
          timestamp: now,
        });
        const inspect = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
        });
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: {
            body: {
              childState: 'running',
              cleanupState: 'pending',
              nativeHandleDigest: null,
              nativeHandleState: 'pending',
              state,
            },
            disposition: 'succeeded',
            harnessInstanceId: 'harness-1',
            operationId: inspect!.operationId,
            schemaVersion: 2,
            sequence: 1,
          },
          timestamp: now,
        });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT agent_session_id AS agentSessionId, lifecycle_state AS lifecycleState,
                      current_turn_id AS currentTurnId, current_attempt_id AS currentAttemptId,
                      cleanup_state AS cleanupState
               FROM agent_session_runtime_bindings
               WHERE agent_session_runtime_binding_id = ?`
              )
              .get('agent-session-binding-1')
          )
        ).toEqual({
          agentSessionId: testEntityId('as', 'agent-session-1'),
          cleanupState: 'clean',
          currentAttemptId: testEntityId('attempt', 'lease-1'),
          currentTurnId: testEntityId('tu', 'turn-1'),
          lifecycleState: state,
        });
        await expect(
          openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
            agentSessionCompatibilityKey: 'c'.repeat(64),
            agentSessionId: testEntityId('as', 'agent-session-2'),
            agentSessionRuntimeBindingId: 'agent-session-binding-2',
            effectiveSetupGeneration: 1,
            harnessInstanceId: 'harness-1',
            threadId: testEntityId('th', 'thread-1'),
            timestamp: now,
            workspaceId: testEntityId('ws', 'workspace-1'),
          })
        ).rejects.toThrow('NanoHost Harness already has a current AgentSession for this Thread.');
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            readNanoHostThreadAgentSessionBinding(
              { sqlite },
              {
                threadId: testEntityId('th', 'thread-1'),
                workspaceId: testEntityId('ws', 'workspace-1'),
              }
            )
          )
        ).toEqual({ agentSessionId: testEntityId('as', 'agent-session-1') });
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare(
              `INSERT INTO agent_session_runtime_bindings (
               agent_session_runtime_binding_id, harness_instance_id, agent_session_id,
               workspace_id, thread_id, agent_session_compatibility_key,
               effective_setup_generation, native_handle_state, native_handle_digest,
               lifecycle_state, current_turn_id, current_attempt_id, next_turn_sequence, cleanup_state,
               created_at, updated_at, image_digest
             ) VALUES (?, 'harness-1', ?, ?, ?, ?, 1, 'pending', NULL,
                       'opening', NULL, NULL, 0, 'clean', ?, ?, ?)`
            )
            .run(
              'agent-session-binding-2',
              testEntityId('as', 'agent-session-2'),
              testEntityId('ws', 'workspace-1'),
              testEntityId('th', 'thread-1'),
              'c'.repeat(64),
              now,
              now,
              `sha256:${'f'.repeat(64)}`
            );
        });
        expect(() =>
          readAdmittedTestNanoHostRefusing(coreDb, (sqlite) =>
            readNanoHostThreadAgentSessionBinding(
              { sqlite },
              {
                threadId: testEntityId('th', 'thread-1'),
                workspaceId: testEntityId('ws', 'workspace-1'),
              }
            )
          )
        ).toThrow('NanoHost Harness already has a current AgentSession for this Thread.');
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it.each(['succeeded', 'refused'] as const)(
    'binds token hashes and settles exact %s results with closed diagnostics',
    async (disposition) => {
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-sequence-')));
      try {
        applyMigrations(coreDb);
        await seedRuntimeTarget(coreDb);
        await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessBindingRef: 'harness-binding-1',
          harnessCompatibilityKey: 'd'.repeat(64),
          harnessInstanceId: 'harness-1',
          imageDigest: `sha256:${'f'.repeat(64)}`,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef: 'sandbox-binding-1',
          sandboxCompatibilityKey: 'a'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-1',
          sandboxRuntimeId: 'sandbox-runtime-1',
          runtimeTargetId: 'nanohost-a1',
          timestamp: now,
        });
        await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'b'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-1'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        });
        await seedSubmittedAttempt(coreDb);
        const workerControlToken = Buffer.alloc(32, 1).toString('base64url');
        const inferenceToken = Buffer.alloc(32, 2).toString('base64url');
        const capabilityToken = Buffer.alloc(32, 3).toString('base64url');
        const tokens = [workerControlToken, inferenceToken, capabilityToken];
        const operationInput = {
          body: {
            aepRef: 'sandbox://aep/1',
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
            contextPackageId: 'context-package-1',
            contextRef: 'sandbox://context/1',
            deadline: submissionDeadline,
            leaseId: testEntityId('attempt', 'lease-1'),
            packageSnapshotId: 'package-snapshot-1',
            threadId: testEntityId('th', 'thread-1'),
            turnId: testEntityId('tu', 'turn-1'),
            turnSequence: 0,
            workspaceId: testEntityId('ws', 'workspace-1'),
          },
          harnessInstanceId: 'harness-1',
          operation: 'turn.start',
          timestamp: now,
        } satisfies Parameters<typeof prepareNanoHostHarnessOperation>[1];
        const prepared = prepareNanoHostHarnessOperation(coreDb, {
          ...operationInput,
          routeToken: () => tokens.shift()!,
        });
        await queueNanoHostHarnessOperation(coreDb, { ...operationInput, prepared });

        const command = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        });
        expect(command).toEqual(prepared.command);
        expect({ ...prepared.command, body: prepared.wireBody }).toMatchObject({
          body: {
            capabilityToken,
            inferenceToken,
            workerControlToken,
          },
          operation: 'turn.start',
          schemaVersion: 2,
          sequence: 0,
        });
        expect(command?.operationId).toMatch(/^[0-9a-f]{64}$/);
        const evidence = readTestNativeAttemptEvidence(coreDb, testEntityId('attempt', 'lease-1'));
        const attempt = {
          ...evidence,
          worker_control_token_hash: evidence.workerControlTokenHash,
          worker_inference_token_hash: evidence.workerInferenceTokenHash,
          worker_capability_token_hash: evidence.workerCapabilityTokenHash,
        };
        expect(attempt).toMatchObject({
          worker_control_token_hash: createHash('sha256')
            .update(Buffer.from(workerControlToken, 'base64url'))
            .digest('hex'),
          worker_inference_token_hash: createHash('sha256')
            .update(Buffer.from(inferenceToken, 'base64url'))
            .digest('hex'),
          worker_capability_token_hash: createHash('sha256')
            .update(Buffer.from(capabilityToken, 'base64url'))
            .digest('hex'),
        });
        expect(
          new Set([
            attempt?.worker_control_token_hash,
            attempt?.worker_inference_token_hash,
            attempt?.worker_capability_token_hash,
          ]).size
        ).toBe(3);
        for (const token of [workerControlToken, inferenceToken, capabilityToken])
          expect(JSON.stringify(attempt)).not.toContain(token);
        const durableHarness = JSON.stringify(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT * FROM harness_instance_records').get()
          )
        );
        expect(durableHarness).not.toContain(workerControlToken);
        expect(durableHarness).not.toContain(inferenceToken);
        expect(durableHarness).not.toContain(capabilityToken);
        expect(
          await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
          })
        ).toBeNull();

        const result = {
          body:
            disposition === 'succeeded'
              ? { nativeHandleDigest: null, nativeHandleState: 'pending', state: 'started' }
              : {
                  reasonCode: 'dependency_failed',
                  startupFailure: {
                    stage: 'workspace_materialization',
                    reason: 'retained_baseline_unavailable',
                  },
                },
          disposition,
          harnessInstanceId: 'harness-1',
          operationId: command!.operationId,
          schemaVersion: 2 as const,
          sequence: 0,
        };
        const explanation = {
          code: 'git_fetch_http_refused',
          stage: 'workspace_materialization',
          operation: 'git.fetch',
          dependency: 'git_remote',
          producer: 'worker-shim',
          observedAt: '2026-09-22T00:00:00.000Z',
          basis: 'direct_observation',
          subprocess: 'exit',
          httpStatus: 403,
          enforcement: 'unavailable',
          evidence: { availability: 'partial', outputTruncated: false },
        } as const;
        for (const startupFailure of [
          {
            stage: 'workspace_materialization',
            reason: 'git_fetch_http_refused',
            explanation: {
              ...explanation,
              observedAt: `2026-09-22T00:00:00.${'0'.repeat(20000)}Z`,
            },
          },
          { stage: 'workspace_materialization', reason: 'git_fetch_tls_failed', explanation },
          { stage: 'workspace_materialization', reason: 'secret-canary' },
          { stage: 'unknown_stage', reason: 'failed' },
        ]) {
          await expect(
            settleNanoHostHarnessOperation(coreDb, {
              sandboxIntegrationBindingRef: 'integration-binding-1',
              result: {
                ...result,
                disposition: 'refused',
                body: { reasonCode: 'dependency_failed', startupFailure },
              },
              timestamp: now,
            })
          ).rejects.toThrow('startup failure is invalid');
        }
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result:
            disposition === 'refused'
              ? {
                  ...result,
                  note: 'ignored',
                  body: {
                    ...result.body,
                    note: 'ignored',
                    startupFailure: {
                      stage: 'workspace_materialization',
                      reason: 'retained_baseline_unavailable',
                      note: 'ignored',
                    },
                  },
                }
              : result,
          timestamp: now,
        });
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result,
          timestamp: now,
        });
        const receipt = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT result_json FROM harness_instance_records').get()
        ) as { result_json: string };
        expect(JSON.parse(receipt.result_json)).toEqual(result);
        await expect(
          settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: { ...result, body: { reasonCode: 'busy' }, disposition: 'refused' },
            timestamp: now,
          })
        ).rejects.toThrow(/conflict|replay|result/i);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT next_sequence AS nextSequence, operation_state AS operationState FROM harness_instance_records'
              )
              .get()
          )
        ).toEqual({ nextSequence: 1, operationState: 'settled' });

        // legacy:docs/specs/20261019-durable_execution_and_control_store.md requires receipt retention and blocked dispatch.
        // Enqueue still accepts settled state without clearing its receipt (nanohost-harness-records.ts:877-905).
        expect(
          await queueNanoHostHarnessOperation(coreDb, {
            body: {
              agentSessionId: testEntityId('as', 'agent-session-1'),
              agentSessionRuntimeBindingId: 'agent-session-binding-1',
            },
            harnessInstanceId: 'harness-1',
            operation: 'session.inspect',
            timestamp: now,
          })
        ).toBe(1);
        const inspect = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
        });
        expect(inspect).toBeNull();
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT result_json FROM harness_instance_records').get()
          )
        ).toEqual(receipt);
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('removes only the closed AgentSession binding and decrements open_session_count', async () => {
    let coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-session-close-')));
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'c'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-2'),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-2'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
        },
        harnessInstanceId: 'harness-1',
        operation: 'session.close',
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });
      const result = {
        body: { childState: 'absent', privateState: 'absent', state: 'closed' },
        disposition: 'succeeded',
        harnessInstanceId: 'harness-1',
        operationId: command!.operationId,
        schemaVersion: 2,
        sequence: command!.sequence,
      } as const;
      const settle = async () =>
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result,
          timestamp: now,
        });
      await expect(settle()).resolves.toBe('settled');

      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT agent_session_id AS agentSessionId FROM agent_session_runtime_bindings ORDER BY agent_session_id'
            )
            .all()
        )
      ).toEqual([{ agentSessionId: testEntityId('as', 'agent-session-2') }]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT open_session_count AS openSessionCount, drain_state AS drainState,
                    lifecycle_state AS lifecycleState FROM harness_instance_records`
            )
            .get()
        )
      ).toEqual({ drainState: 'accepting', lifecycleState: 'open', openSessionCount: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT lifecycle_state AS lifecycleState, health_state AS healthState,
                    drain_state AS drainState, cleanup_state AS cleanupState FROM sandbox_runtime_records`
            )
            .get()
        )
      ).toEqual({
        cleanupState: 'clean',
        drainState: 'accepting',
        healthState: 'ready',
        lifecycleState: 'open',
      });
      // DX Physical Receipt Consumption: idle close consumes through Core, without a Turn.
      expect(readConsumedNanoHostHarnessResult(coreDb, result) !== null).toBe(true);
      const retained = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite.prepare('SELECT result_json, result_fingerprint FROM harness_instance_records').get()
      ) as { result_json: string; result_fingerprint: string };
      const root = coreDb.dataRoot;
      coreDb.sqlite.close();
      coreDb = openCoreDb(root);
      expect(readConsumedNanoHostHarnessResult(coreDb, result) !== null).toBe(true);
      expect(await settle()).toBe('replayed');
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding(
            { sqlite },
            {
              workspaceId: testEntityId('ws', 'workspace-1'),
              threadId: testEntityId('th', 'thread-1'),
            }
          )
        )
      ).toBeNull();
      const sibling = {
        workspaceId: testEntityId('ws', 'workspace-1'),
        threadId: testEntityId('th', 'thread-2'),
      };
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding({ sqlite }, sibling)
        )
      ).toEqual({
        agentSessionId: testEntityId('as', 'agent-session-2'),
      });
      // Fault injection changes a real settled receipt; it creates no successful setup fact.
      const receipt = JSON.parse(retained.result_json) as Record<string, unknown>;
      const writeFault = (value: Record<string, unknown>, fingerprint?: string) => {
        const bytes = JSON.stringify(value);
        mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare('UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?')
            .run(bytes, fingerprint ?? createHash('sha256').update(bytes).digest('hex'));
        });
      };
      // Both false and a refusal exception mean the invalid receipt was not acknowledged.
      const consumed = (
        incoming: Parameters<typeof readConsumedNanoHostHarnessResult>[1] = result
      ) => {
        try {
          return readConsumedNanoHostHarnessResult(coreDb, incoming) !== null;
        } catch {
          return false;
        }
      };
      const { consumerContext: _namespace, ...withoutNamespace } = receipt;
      writeFault(withoutNamespace);
      expect(consumed()).toBe(false);
      writeFault({
        ...receipt,
        consumerContext: {
          workspaceId: testEntityId('ws', 'other-workspace'),
          threadId: sibling.threadId,
        },
      });
      expect(consumed()).toBe(false);
      writeFault(receipt);
      expect(consumed({ ...result, body: { ...result.body, privateState: 'present' } })).toBe(
        false
      );
      writeFault(receipt, '0'.repeat(64));
      expect(consumed()).toBe(false);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding({ sqlite }, sibling)
        )
      ).toEqual({
        agentSessionId: testEntityId('as', 'agent-session-2'),
      });
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare('UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?')
          .run(retained.result_json, retained.result_fingerprint);
      });
      expect(consumed()).toBe(true);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([1, 2])(
    'releases only the occupancy owned by closed binding %i',
    async (closedSession) => {
      const coreDb = await openActiveTurnDb('openkit-harness-close-occupancy-');
      try {
        recordFinalStatus(coreDb, 'failed', 'error');
        await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'c'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-2'),
          agentSessionRuntimeBindingId: 'agent-session-binding-2',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-2'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        });
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            agentSessionId: testEntityId('as', `agent-session-${closedSession}`),
            agentSessionRuntimeBindingId: `agent-session-binding-${closedSession}`,
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.close',
          timestamp: now,
        });
        const command = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
        });
        const result = {
          body: { childState: 'absent', privateState: 'absent', state: 'closed' },
          disposition: 'succeeded',
          harnessInstanceId: 'harness-1',
          operationId: command!.operationId,
          schemaVersion: 2,
          sequence: command!.sequence,
        } as const;
        expect(
          await settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: { ...result, note: 'ignored', body: { ...result.body, note: 'ignored' } },
            timestamp: now,
          })
        ).toBe('settled');
        const stored = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT result_json, result_fingerprint FROM harness_instance_records')
            .get()
        ) as { result_json: string; result_fingerprint: string };
        const retained = JSON.parse(stored.result_json) as Record<string, unknown>;
        const { consumerContext, ...retainedResult } = retained;
        // DX Physical Receipt Consumption retains the removed binding's namespace and Core idle proof.
        expect(retainedResult).toEqual(result);
        expect(consumerContext).toEqual({
          workspaceId: testEntityId('ws', 'workspace-1'),
          threadId: testEntityId('th', `thread-${closedSession}`),
        });
        // Session 1 still owns Turn occupancy; session 2 is idle and consumes in the Core transaction.
        const acknowledgements = coreDb.sqlite
          .prepare(`SELECT s.state, s.control_json, e.phase
            FROM control_execution_steps s JOIN control_executions e ON e.id = s.execution_id
            WHERE json_extract(s.control_json, '$.definitionVersion') = 'core-harness-consume/v1'
              AND json_extract(s.invocation_json, '$.carriage.requestId') = ?`)
          .all(result.operationId);
        expect(acknowledgements).toHaveLength(closedSession === 2 ? 1 : 0);
        if (closedSession === 2) {
          expect(acknowledgements[0]).toMatchObject({ state: 'completed', phase: 'closed' });
          const control = JSON.parse(
            (acknowledgements[0] as { control_json: string }).control_json
          );
          expect(control.inputRefs).toEqual([commandInputHash(result).slice(7)]);
          expect(control.outputRefs).toEqual([commandInputHash(result).slice(7)]);
          expect(JSON.parse(control.authorityRefs[0])).toMatchObject({
            workspaceId: testEntityId('ws', 'workspace-1'),
            threadId: testEntityId('th', `thread-${closedSession}`),
          });
        }
        expect(readConsumedNanoHostHarnessResult(coreDb, result) !== null).toBe(
          closedSession === 2
        );
        expect(stored.result_fingerprint).toBe(
          createHash('sha256').update(stored.result_json).digest('hex')
        );
        const retainedBytes = JSON.stringify({
          ...retained,
          note: 'retained extension',
          body: { ...result.body, note: 'retained extension' },
        });
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare('UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?')
            .run(retainedBytes, createHash('sha256').update(retainedBytes).digest('hex'));
        });
        expect(
          await settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: { ...result, note: 'ignored', body: { ...result.body, note: 'ignored' } },
            timestamp: now,
          })
        ).toBe('replayed');
        expect(
          (
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite.prepare('SELECT result_json FROM harness_instance_records').get()
            ) as {
              result_json: string;
            }
          ).result_json
        ).toBe(retainedBytes);
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare('UPDATE harness_instance_records SET result_fingerprint = ?')
            .run('0'.repeat(64));
        });
        await expect(
          settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result,
            timestamp: now,
          })
        ).rejects.toThrow(/fingerprint/);
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare('UPDATE harness_instance_records SET result_fingerprint = ?')
            .run(createHash('sha256').update(retainedBytes).digest('hex'));
        });
        await expect(
          settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: { ...result, body: { ...result.body, childState: 'running' } },
            timestamp: now,
          })
        ).rejects.toThrow(/replay|conflict/);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT active_turn_count AS activeTurnCount, open_session_count AS openSessionCount,
                    operation_state AS operationState FROM harness_instance_records`
              )
              .get()
          )
        ).toEqual({
          activeTurnCount: closedSession === 1 ? 0 : 1,
          openSessionCount: 1,
          operationState: 'settled',
        });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT agent_session_id AS agentSessionId, current_turn_id AS currentTurnId,
                    current_attempt_id AS currentAttemptId FROM agent_session_runtime_bindings`
              )
              .all()
          )
        ).toEqual([
          closedSession === 1
            ? {
                agentSessionId: testEntityId('as', 'agent-session-2'),
                currentTurnId: null,
                currentAttemptId: null,
              }
            : {
                agentSessionId: testEntityId('as', 'agent-session-1'),
                currentTurnId: testEntityId('tu', 'turn-1'),
                currentAttemptId: testEntityId('attempt', 'lease-1'),
              },
        ]);
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it.each(['refused', 'unknown'] as const)(
    'preserves active binding occupancy after %s session.close',
    async (disposition) => {
      const coreDb = await openActiveTurnDb('openkit-harness-close-unproved-');
      try {
        recordFinalStatus(coreDb, 'failed', 'error');
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.close',
          timestamp: now,
        });
        const command = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
        });
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: {
            body: {
              reasonCode: disposition === 'unknown' ? 'outcome_unknown' : 'cleanup_required',
            },
            disposition,
            harnessInstanceId: 'harness-1',
            operationId: command!.operationId,
            schemaVersion: 2,
            sequence: command!.sequence,
          },
          timestamp: now,
        });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT active_turn_count AS activeTurnCount, open_session_count AS openSessionCount
               FROM harness_instance_records`
              )
              .get()
          )
        ).toEqual({ activeTurnCount: 1, openSessionCount: 1 });
        // cleanup_required fences admission without releasing the Turn. Unknown already drains.
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT drain_state AS drainState, lifecycle_state AS lifecycleState
               FROM harness_instance_records`
              )
              .get()
          )
        ).toEqual({ drainState: 'draining', lifecycleState: 'failed' });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT current_turn_id AS currentTurnId, current_attempt_id AS currentAttemptId
               FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ?`
              )
              .get('agent-session-binding-1')
          )
        ).toEqual({
          currentTurnId: testEntityId('tu', 'turn-1'),
          currentAttemptId: testEntityId('attempt', 'lease-1'),
        });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it.each([
    {
      expected: { active: 0, lifecycleState: 'open', turnId: null },
      inspection: { cleanupState: 'clean', ready: true, state: 'open' },
      interruptFirst: false,
      name: 'releases the Turn slot on a clean open inspection',
    },
    {
      expected: { active: 0, lifecycleState: 'failed', turnId: null },
      inspection: { cleanupState: 'clean', ready: false, state: 'failed' },
      interruptFirst: false,
      name: 'releases the Turn slot on a clean failed inspection',
    },
    {
      expected: { active: 1, lifecycleState: 'failed', turnId: testEntityId('tu', 'turn-1') },
      inspection: { cleanupState: 'unknown', ready: false, state: 'failed' },
      interruptFirst: false,
      name: 'retains the Turn slot on an inspection without clean state',
    },
    {
      expected: { active: 1, lifecycleState: 'active', turnId: testEntityId('tu', 'turn-1') },
      inspection: null,
      interruptFirst: true,
      name: 'retains the Turn slot after a successful interrupt',
    },
    {
      expected: { active: 0, lifecycleState: 'open', turnId: null },
      inspection: { cleanupState: 'clean', ready: true, state: 'open' },
      interruptFirst: true,
      name: 'releases an interrupted Turn only at the clean inspection',
    },
  ] as const)('$name', async ({ expected, inspection, interruptFirst }) => {
    const coreDb = await openActiveTurnDb('openkit-harness-turn-barrier-');
    // Session credentials outlive each Turn; stopping a Turn cannot mint or revoke a binding credential.
    const inferenceDigest = createHash('sha256')
      .update('resident-inference-loopback')
      .digest('hex');
    const capabilityDigest = createHash('sha256')
      .update('resident-capability-loopback')
      .digest('hex');
    await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
      sqlite
        .prepare(`UPDATE agent_session_runtime_bindings
      SET inference_loopback_credential_digest = ?, capability_loopback_credential_digest = ?
      WHERE agent_session_runtime_binding_id = ?`)
        .run(inferenceDigest, capabilityDigest, 'agent-session-binding-1');
    });
    const settle = async (
      operation: 'session.inspect' | 'turn.interrupt',
      commandBody: Readonly<Record<string, unknown>>,
      resultBody: Readonly<Record<string, unknown>>
    ) => {
      await queueNanoHostHarnessOperation(coreDb, {
        body: commandBody,
        harnessInstanceId: 'harness-1',
        operation,
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });
      expect(
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: {
            body: resultBody,
            disposition: 'succeeded',
            harnessInstanceId: 'harness-1',
            operationId: command!.operationId,
            schemaVersion: 2,
            sequence: command!.sequence,
          },
          timestamp: now,
        })
      ).toBe('settled');
      if (operation === 'turn.interrupt') await consumeFixtureWorkspaceResult(coreDb);
    };
    try {
      if (interruptFirst) {
        await settle(
          'turn.interrupt',
          { ...interruptBody(), purpose: 'interrupt' },
          { childState: 'running', state: 'interrupted' }
        );
      }
      recordFinalStatus(coreDb, 'failed', 'error');
      if (inspection) {
        await settle(
          'session.inspect',
          {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          {
            childState: 'running',
            cleanupState: inspection.cleanupState,
            nativeHandleDigest: inspection.ready ? 'e'.repeat(64) : null,
            nativeHandleState: inspection.ready ? 'ready' : 'absent',
            state: inspection.state,
          }
        );
      }
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT h.active_turn_count AS active, b.lifecycle_state AS lifecycleState,
                    b.current_turn_id AS turnId
             FROM agent_session_runtime_bindings b
             JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id`
            )
            .get()
        )
      ).toEqual(expected);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT h.open_session_count AS openSessions,
        b.inference_loopback_credential_digest AS inferenceDigest,
        b.capability_loopback_credential_digest AS capabilityDigest
        FROM agent_session_runtime_bindings b JOIN harness_instance_records h
        ON h.harness_instance_id = b.harness_instance_id`)
            .get()
        )
      ).toEqual({
        openSessions: 1,
        inferenceDigest,
        capabilityDigest,
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([
    { state: 'closed', queued: false, retainedCollision: true },
    { state: 'open', queued: false, retainedCollision: true },
    { state: 'closed', queued: true, retainedCollision: true },
    { state: 'open', queued: true, retainedCollision: true },
    { state: 'closed', queued: true, retainedCollision: false },
    { state: 'open', queued: true, retainedCollision: false },
  ])(
    'keeps $state inspection core on replay (queued=$queued, retained collision=$retainedCollision)',
    async ({ state, queued, retainedCollision }) => {
      const coreDb = await openOpeningBindingDb('openkit-harness-inspection-replay-');
      try {
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.inspect',
          timestamp: now,
        });
        const command = (await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        }))!;
        const body = {
          state,
          nativeHandleState: state === 'closed' ? 'absent' : 'pending',
          nativeHandleDigest: null,
          childState: 'absent',
          cleanupState: 'clean',
        };
        const collision = state === 'closed' ? { privateState: 'absent' } : { maxActiveTurns: 1 };
        const result = {
          body,
          disposition: 'succeeded' as const,
          harnessInstanceId: 'harness-1',
          operationId: command.operationId,
          schemaVersion: 2 as const,
          sequence: command.sequence,
        };
        const settle = async (replayBody: Record<string, unknown>) =>
          await settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: { ...result, body: replayBody },
            timestamp: now,
          });
        expect(await settle(body)).toBe('settled');
        const retainedBytes = JSON.stringify({
          ...result,
          body: {
            ...body,
            ...(retainedCollision ? collision : {}),
            note: 'retained inert addition',
          },
        });
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare('UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?')
            .run(retainedBytes, createHash('sha256').update(retainedBytes).digest('hex'));
        });
        if (queued)
          await queueNanoHostHarnessOperation(coreDb, {
            body: {},
            harnessInstanceId: 'harness-1',
            operation: 'harness.drain',
            timestamp: now,
          });
        // Buffer.equals compares every SQLite byte without deep equality enumerating byte indexes.
        const before = serializeFixtureAuthority(coreDb);
        const extended = { ...body, ...collision, note: 'different inert addition' };
        expect(await settle(extended)).toBe('replayed');
        if (queued && retainedCollision) {
          // The close/open interpretation still requires the colliding core on incoming replay.
          await expect(settle(body)).rejects.toThrow(/result.*match|conflict/i);
        } else {
          // Even a collision in incoming metadata cannot affect the trusted predecessor reader.
          expect(await settle(body)).toBe('replayed');
        }
        expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
        for (const cleanupState of ['unknown', 'future']) {
          await expect(settle({ ...extended, cleanupState })).rejects.toThrow();
          expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
        }
        for (const missing of [
          'cleanupState',
          'childState',
          'nativeHandleState',
          'nativeHandleDigest',
        ]) {
          const incomplete: Record<string, unknown> = { ...extended };
          delete incomplete[missing];
          await expect(settle(incomplete)).rejects.toThrow();
          expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it.each(['plain', 'workspace'] as const)(
    'acknowledges a lost %s refusal receipt with a queued successor and exact retained consumption',
    async (kind) => {
      const coreDb = await openOpeningBindingDb('openkit-harness-refusal-replay-');
      try {
        await queueNanoHostHarnessOperation(coreDb, {
          body: sessionOpenBody(),
          harnessInstanceId: 'harness-1',
          operation: 'session.open',
          timestamp: now,
        });
        const command = (await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        }))!;
        const body: Record<string, unknown> =
          kind === 'plain'
            ? { reasonCode: 'busy' }
            : {
                reasonCode: 'dependency_failed',
                startupFailure: { stage: 'workspace_materialization', reason: 'git_fetch_failed' },
              };
        const result = {
          body,
          disposition: 'refused' as const,
          harnessInstanceId: 'harness-1',
          operationId: command.operationId,
          schemaVersion: 2 as const,
          sequence: command.sequence,
        };
        const settle = async (replayBody: Record<string, unknown>) =>
          await settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: { ...result, body: replayBody },
            timestamp: now,
          });
        expect(await settle(body)).toBe('settled');
        const consumption = await consumeFixtureWorkspaceResult(coreDb);
        expect(consumption).toMatchObject({
          operationId: command.operationId,
          sequence: command.sequence,
          consumerReceipt: expect.any(String),
        });
        await queueNanoHostHarnessOperation(coreDb, {
          body: {},
          harnessInstanceId: 'harness-1',
          operation: 'harness.drain',
          timestamp: now,
        });
        const before = serializeFixtureAuthority(coreDb);
        expect(await settle(body)).toBe('replayed');
        expect(
          await settle({
            ...body,
            note: 'ignored',
            ...(kind === 'workspace'
              ? {
                  startupFailure: {
                    ...(body.startupFailure as Record<string, unknown>),
                    note: 'ignored',
                  },
                }
              : {}),
          })
        ).toBe('replayed');
        expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
        expect(readFixtureWorkspaceConsumption(coreDb)).toEqual(consumption);
        const changedBodies = [
          { ...body, reasonCode: 'conflict' },
          { ...body, reasonCode: 'future' },
          ...(kind === 'workspace'
            ? [
                {
                  ...body,
                  startupFailure: {
                    stage: 'workspace_materialization',
                    reason: 'git_checkout_failed',
                  },
                },
                { ...body, startupFailure: { stage: 'native_spawn', reason: 'git_fetch_failed' } },
                { reasonCode: 'dependency_failed' },
              ]
            : []),
        ];
        for (const changed of changedBodies) {
          await expect(settle(changed)).rejects.toThrow();
          expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
          expect(readFixtureWorkspaceConsumption(coreDb)).toEqual(consumption);
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('refuses an unmatched queued predecessor without rewriting its fingerprint-valid receipt', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-unmatched-replay-');
    try {
      await queueNanoHostHarnessOperation(coreDb, {
        body: {},
        harnessInstanceId: 'harness-1',
        operation: 'harness.drain',
        timestamp: now,
      });
      const command = (await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      }))!;
      const result = {
        body: { state: 'draining', activeTurns: 0, openSessions: 0 },
        disposition: 'succeeded' as const,
        harnessInstanceId: 'harness-1',
        operationId: command.operationId,
        schemaVersion: 2 as const,
        sequence: command.sequence,
      };
      await settleNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result,
        timestamp: now,
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: {},
        harnessInstanceId: 'harness-1',
        operation: 'harness.drain',
        timestamp: now,
      });
      // Exact drain replay and changed core use this receiver owner, without a synthetic consumer.
      const beforeReplay = serializeFixtureAuthority(coreDb);
      const replay = async (body: Record<string, unknown>) =>
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: { ...result, body },
          timestamp: now,
        });
      expect(await replay({ ...result.body, note: 'ignored replay addition' })).toBe('replayed');
      expect(serializeFixtureAuthority(coreDb).equals(beforeReplay)).toBe(true);
      await expect(replay({ ...result.body, activeTurns: 1 })).rejects.toThrow();
      expect(serializeFixtureAuthority(coreDb).equals(beforeReplay)).toBe(true);
      const bytes = JSON.stringify({ ...result, body: { state: 'future' } });
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare('UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?')
          .run(bytes, createHash('sha256').update(bytes).digest('hex'));
      });
      const before = serializeFixtureAuthority(coreDb);
      await expect(
        settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result,
          timestamp: now,
        })
      ).rejects.toThrow();
      expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([false, true])(
    'checks queued session.close replay without selector priority (inspection collision=%s)',
    async (inspectionCollision) => {
      const coreDb = openCoreDb(
        mkdtempSync(join(tmpdir(), 'openkit-harness-close-replay-queued-'))
      );
      try {
        applyMigrations(coreDb);
        await seedRuntimeTarget(coreDb);
        await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessBindingRef: 'harness-binding-1',
          harnessCompatibilityKey: 'd'.repeat(64),
          harnessInstanceId: 'harness-1',
          imageDigest: `sha256:${'f'.repeat(64)}`,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef: 'sandbox-binding-1',
          sandboxCompatibilityKey: 'a'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-1',
          sandboxRuntimeId: 'sandbox-runtime-1',
          runtimeTargetId: 'nanohost-a1',
          timestamp: now,
        });
        await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'b'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-1'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        });
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.close',
          timestamp: now,
        });
        const command = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
        });
        const closeResult = {
          body: { childState: 'absent', privateState: 'absent', state: 'closed' },
          disposition: 'succeeded' as const,
          harnessInstanceId: 'harness-1',
          operationId: command!.operationId,
          schemaVersion: 2 as const,
          sequence: 0,
        };
        await settleNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: closeResult,
          timestamp: now,
        });
        await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          agentSessionCompatibilityKey: 'c'.repeat(64),
          agentSessionId: testEntityId('as', 'agent-session-2'),
          agentSessionRuntimeBindingId: 'agent-session-binding-2',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-1',
          threadId: testEntityId('th', 'thread-2'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'workspace-1'),
        });
        await queueNanoHostHarnessOperation(coreDb, {
          body: {
            adapterId: 'codex',
            agentSessionCompatibilityKey: 'c'.repeat(64),
            agentSessionId: testEntityId('as', 'agent-session-2'),
            agentSessionRuntimeBindingId: 'agent-session-binding-2',
            effectiveSetupGeneration: 1,
            resume: null,
            threadId: testEntityId('th', 'thread-2'),
            workspaceId: testEntityId('ws', 'workspace-1'),
          },
          harnessInstanceId: 'harness-1',
          operation: 'session.open',
          timestamp: now,
        });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT operation AS operation, operation_id AS operationId,
                    operation_state AS operationState FROM harness_instance_records
             WHERE harness_instance_id = ?`
              )
              .get('harness-1')
          )
        ).toEqual({
          operation: 'session.open',
          operationId: expect.stringMatching(/^[0-9a-f]{64}$/),
          operationState: 'queued',
        });
        if (inspectionCollision) {
          const bytes = JSON.stringify({
            ...closeResult,
            body: {
              ...closeResult.body,
              nativeHandleState: 'absent',
              nativeHandleDigest: null,
              cleanupState: 'clean',
            },
          });
          await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
            sqlite
              .prepare(
                'UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?'
              )
              .run(bytes, createHash('sha256').update(bytes).digest('hex'));
          });
        }
        const before = serializeFixtureAuthority(coreDb);
        const replay = async () =>
          await settleNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
            result: closeResult,
            timestamp: now,
          });
        if (inspectionCollision) await expect(replay()).rejects.toThrow(/result.*match|conflict/i);
        else expect(await replay()).toBe('replayed');
        expect(serializeFixtureAuthority(coreDb).equals(before)).toBe(true);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `SELECT operation AS operation, operation_id AS operationId,
                    operation_state AS operationState FROM harness_instance_records
             WHERE harness_instance_id = ?`
              )
              .get('harness-1')
          )
        ).toEqual({
          operation: 'session.open',
          operationId: expect.stringMatching(/^[0-9a-f]{64}$/),
          operationState: 'queued',
        });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('records unknown session.close without inferring binding removal', async () => {
    const coreDb = openCoreDb(
      mkdtempSync(join(tmpdir(), 'openkit-harness-session-close-unknown-'))
    );
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'c'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-2'),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-2'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
        },
        harnessInstanceId: 'harness-1',
        operation: 'session.close',
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });
      await settleNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result: {
          body: { reasonCode: 'outcome_unknown' },
          disposition: 'unknown',
          harnessInstanceId: 'harness-1',
          operationId: command!.operationId,
          schemaVersion: 2,
          sequence: 0,
        },
        timestamp: now,
      });

      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT open_session_count AS openSessionCount, drain_state AS drainState,
                    lifecycle_state AS lifecycleState, operation_state AS operationState
             FROM harness_instance_records`
            )
            .get()
        )
      ).toEqual({
        drainState: 'draining',
        lifecycleState: 'failed',
        openSessionCount: 2,
        operationState: 'unknown',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT lifecycle_state AS lifecycleState, health_state AS healthState,
                    drain_state AS drainState, cleanup_state AS cleanupState FROM sandbox_runtime_records`
            )
            .get()
        )
      ).toEqual({
        cleanupState: 'unknown',
        drainState: 'draining',
        healthState: 'unknown',
        lifecycleState: 'failed',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT agent_session_id AS agentSessionId FROM agent_session_runtime_bindings ORDER BY agent_session_id'
            )
            .all()
        )
      ).toEqual([
        { agentSessionId: testEntityId('as', 'agent-session-1') },
        { agentSessionId: testEntityId('as', 'agent-session-2') },
      ]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('omits Goal pinning from Sandbox records, session.open and turn.start', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-goal-pin-')));
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      const sandboxColumns = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite.prepare('PRAGMA table_info(sandbox_runtime_records)').all()
      ) as { name: string; notnull: number }[];
      expect(sandboxColumns.map((column) => column.name)).not.toContain('pinned_goal_id');

      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });

      const sessionOpenBody = {
        adapterId: 'codex',
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        resume: null,
        threadId: testEntityId('th', 'thread-1'),
        workspaceId: testEntityId('ws', 'workspace-1'),
      };
      const preparedOpen = prepareNanoHostHarnessOperation(coreDb, {
        body: sessionOpenBody,
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      await queueNanoHostHarnessOperation(coreDb, {
        prepared: preparedOpen,
        body: sessionOpenBody,
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      const sessionOpenCommand = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });
      expect(Object.keys(preparedOpen.wireBody).sort()).toEqual(
        [
          ...Object.keys(sessionOpenBody),
          'capabilityLoopbackCredential',
          'inferenceLoopbackCredential',
        ].sort()
      );
      expect(sessionOpenCommand?.body).not.toHaveProperty('goalId');
      expect(sessionOpenCommand?.body).not.toHaveProperty('pin');
      expect(sessionOpenCommand?.body).not.toHaveProperty('pinnedGoalId');
      await settleNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result: {
          body: {
            maxActiveTurns: 20,
            nativeHandleDigest: null,
            nativeHandleState: 'pending',
            state: 'open',
          },
          disposition: 'succeeded',
          harnessInstanceId: 'harness-1',
          operationId: sessionOpenCommand!.operationId,
          schemaVersion: 2,
          sequence: 0,
        },
        timestamp: now,
      });
      await consumeFixtureWorkspaceResult(coreDb);

      await seedSubmittedAttempt(coreDb);
      const turnStartBody = {
        aepRef: 'sandbox://aep/1',
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        contextPackageId: 'context-package-1',
        contextRef: 'sandbox://context/1',
        deadline: submissionDeadline,
        leaseId: testEntityId('attempt', 'lease-1'),
        packageSnapshotId: 'package-snapshot-1',
        threadId: testEntityId('th', 'thread-1'),
        turnId: testEntityId('tu', 'turn-1'),
        turnSequence: 0,
        workspaceId: testEntityId('ws', 'workspace-1'),
      };
      await queueNanoHostHarnessOperation(coreDb, {
        body: turnStartBody,
        harnessInstanceId: 'harness-1',
        operation: 'turn.start',
        timestamp: now,
      });
      const queuedTurnStart = JSON.parse(
        (
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare('SELECT command_body_json AS commandBodyJson FROM harness_instance_records')
              .get()
          ) as { commandBodyJson: string }
        ).commandBodyJson
      ) as Record<string, unknown>;
      expect(Object.keys(queuedTurnStart).sort()).toEqual(
        [
          ...Object.keys(turnStartBody),
          'capabilityTokenHash',
          'inferenceTokenHash',
          'workerControlTokenHash',
        ].sort()
      );
      expect(queuedTurnStart).not.toHaveProperty('goalId');
      expect(queuedTurnStart).not.toHaveProperty('pin');
      expect(queuedTurnStart).not.toHaveProperty('pinnedGoalId');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('prepares two distinct fresh loopback credentials at session.open and persists only their digests', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-loopback-credentials-');
    const inference = Buffer.alloc(32, 1).toString('base64url');
    const capability = Buffer.alloc(32, 2).toString('base64url');
    try {
      // A repeated draw is redrawn so the two credentials always differ.
      const draws = [inference, inference, capability];
      const operationInput = {
        body: sessionOpenBody(),
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      } satisfies Parameters<typeof prepareNanoHostHarnessOperation>[1];
      const prepared = prepareNanoHostHarnessOperation(coreDb, {
        ...operationInput,
        loopbackCredential: () => draws.shift() ?? 'unexpected',
      });
      await queueNanoHostHarnessOperation(coreDb, { ...operationInput, prepared });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      });

      expect(command).toEqual(prepared.command);
      expect(prepared.wireBody).toMatchObject({
        capabilityLoopbackCredential: capability,
        inferenceLoopbackCredential: inference,
      });
      expect(draws).toEqual([]);
      const digest = (credential: string) =>
        createHash('sha256').update(credential, 'utf8').digest('hex');
      const durable = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT h.command_body_json AS commandBody,
                  b.inference_loopback_credential_digest AS inferenceDigest,
                  b.capability_loopback_credential_digest AS capabilityDigest
           FROM harness_instance_records h
           JOIN agent_session_runtime_bindings b ON b.harness_instance_id = h.harness_instance_id`
          )
          .get()
      ) as { capabilityDigest: string; commandBody: string; inferenceDigest: string };
      expect(durable.inferenceDigest).toBe(digest(inference));
      expect(durable.capabilityDigest).toBe(digest(capability));
      expect(JSON.parse(durable.commandBody)).toMatchObject({
        capabilityLoopbackCredentialHash: digest(capability),
        inferenceLoopbackCredentialHash: digest(inference),
      });
      expect(durable.commandBody).not.toContain(inference);
      expect(durable.commandBody).not.toContain(capability);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('accepts only a null resume or one exact locator and digest pair on session.open', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-resume-pair-');
    try {
      for (const resume of [
        { locator: testEntityId('as', 'agent-session-0') },
        { digest: 'not-a-digest', locator: testEntityId('as', 'agent-session-0') },
        {
          digest: 'a'.repeat(64),
          extra: 'forbidden',
          locator: testEntityId('as', 'agent-session-0'),
        },
        testEntityId('as', 'agent-session-0'),
      ]) {
        await expect(
          queueNanoHostHarnessOperation(coreDb, {
            body: { ...sessionOpenBody(), resume },
            harnessInstanceId: 'harness-1',
            operation: 'session.open',
            timestamp: now,
          })
        ).rejects.toThrow();
      }
      const { resume: _resume, ...withoutResume } = sessionOpenBody();
      await expect(
        queueNanoHostHarnessOperation(coreDb, {
          body: withoutResume,
          harnessInstanceId: 'harness-1',
          operation: 'session.open',
          timestamp: now,
        })
      ).rejects.toThrow();

      const resume = { digest: 'a'.repeat(64), locator: testEntityId('as', 'agent-session-0') };
      await queueNanoHostHarnessOperation(coreDb, {
        body: { ...sessionOpenBody(), resume },
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      expect(
        (
          await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-binding-1',
          })
        )?.body
      ).toMatchObject({ resume });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('requires a closed interrupt purpose before queuing the Harness operation', async () => {
    const coreDb = await openActiveTurnDb('openkit-harness-interrupt-purpose-');
    try {
      const body = interruptBody();
      for (const invalidBody of [
        body,
        { ...body, purpose: 'unknown' },
        // The human-gate stop was retired with bounded Turns; interrupt is the only purpose.
        { ...body, purpose: 'human-gate' },
        { ...body, command: 'forbidden', purpose: 'interrupt' },
      ]) {
        await expect(
          queueNanoHostHarnessOperation(coreDb, {
            body: invalidBody,
            harnessInstanceId: 'harness-1',
            operation: 'turn.interrupt',
            timestamp: now,
          })
        ).rejects.toThrow();
        expect(harnessOperation(coreDb)).toEqual({ operation: 'turn.start', state: 'settled' });
      }

      await queueNanoHostHarnessOperation(coreDb, {
        body: { ...body, purpose: 'interrupt' },
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      expect(harnessOperation(coreDb)).toEqual({ operation: 'turn.interrupt', state: 'queued' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('admits one interrupt only for the exact current binding and live lease lineage', async () => {
    const coreDb = await openActiveTurnDb('openkit-harness-interrupt-lineage-');
    try {
      const body = { ...interruptBody(), purpose: 'interrupt' };
      const expectRejected = async (reason: string, message?: string) => {
        const input = {
          body,
          harnessInstanceId: 'harness-1',
          operation: 'turn.interrupt',
          timestamp: now,
        } as const;
        if (message) await expectHarnessPreparationRefusal(coreDb, input, message);
        else await expect(queueNanoHostHarnessOperation(coreDb, input), reason).rejects.toThrow();
        expect(harnessOperation(coreDb)).toEqual({ operation: 'turn.start', state: 'settled' });
      };
      for (const [column, wrongValue, originalValue] of [
        ['current_turn_id', testEntityId('tu', 'turn-other'), testEntityId('tu', 'turn-1')],
        [
          'current_attempt_id',
          testEntityId('attempt', 'lease-other'),
          testEntityId('attempt', 'lease-1'),
        ],
      ] as const) {
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare(
              `UPDATE agent_session_runtime_bindings SET ${column} = ? WHERE agent_session_runtime_binding_id = ?`
            )
            .run(wrongValue, 'agent-session-binding-1');
        });
        await expectRejected(column);
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare(
              `UPDATE agent_session_runtime_bindings SET ${column} = ? WHERE agent_session_runtime_binding_id = ?`
            )
            .run(originalValue, 'agent-session-binding-1');
        });
      }

      const attemptId = testEntityId('attempt', 'lease-1');
      const parent = requireSchedulerAdmissionEntry(coreDb, 'queue-1');
      const { workspaceId, threadId, turnId } = parent;
      const updateScope = coreDb.sqlite.prepare(`UPDATE scheduler_execution_attempts
        SET queue_entry_id = ?, workspace_id = ?, thread_id = ?, turn_id = ? WHERE attempt_id = ?`);
      const insertDecoy = coreDb.sqlite.prepare(`INSERT INTO scheduler_admission_entries
        (queue_entry_id, backend_id, input_hash, trigger_actor_json, workspace_roots_json,
         workspace_id, thread_id, turn_id, input_id, input_digest, requested_agent_id, enqueued_at, status)
        VALUES (@queueEntryId, @backendId, @inputHash, @actorJson, '[]', @workspaceId, @threadId,
                @turnId, @inputId, @digest, @requestedAgentId, @enqueuedAt, 'cancelled')`);
      for (const [column, target] of [
        ['workspace_id', { workspaceId: testEntityId('ws', 'workspace-other'), threadId, turnId }],
        ['thread_id', { workspaceId, threadId: testEntityId('th', 'thread-other'), turnId }],
        ['turn_id', { workspaceId, threadId, turnId: testEntityId('tu', 'turn-other') }],
      ] as const) {
        const queueEntryId = `decoy-queue-${column}`;
        const inputRef = schedulerFixtureInput(
          target.workspaceId,
          target.turnId,
          'Decoy admission'
        );
        const draft = {
          ...target,
          queueEntryId,
          backendId: parent.backendId,
          requestedAgentId: parent.requestedAgentId,
          triggerActor: parent.triggerActor,
          inputRef,
        };
        insertDecoy.run({
          ...draft,
          inputHash: schedulerAdmissionInputHash(draft),
          actorJson: JSON.stringify(draft.triggerActor),
          inputId: inputRef.inputId,
          digest: inputRef.digest,
          enqueuedAt: parent.enqueuedAt,
        });
        updateScope.run(
          queueEntryId,
          target.workspaceId,
          target.threadId,
          target.turnId,
          attemptId
        );
        await expectRejected(column, 'conflicts with the live lease lineage');
        updateScope.run(parent.queueEntryId, workspaceId, threadId, turnId, attemptId);
      }

      for (const [column, wrongValue, originalValue] of [
        [
          'agent_session_id',
          testEntityId('as', 'agent-session-other'),
          testEntityId('as', 'agent-session-1'),
        ],
        ['input_ref', 'package-snapshot-other', 'package-snapshot-1'],
        ['phase', 'closed', 'open'],
      ] as const) {
        coreDb.sqlite
          .prepare(`UPDATE scheduler_execution_attempts SET ${column} = ? WHERE attempt_id = ?`)
          .run(wrongValue, attemptId);
        await expectRejected(column);
        coreDb.sqlite
          .prepare(`UPDATE scheduler_execution_attempts SET ${column} = ? WHERE attempt_id = ?`)
          .run(originalValue, attemptId);
      }

      recordFinalStatus(coreDb, 'completed', 'completed');
      await expectRejected('accepted final status');
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite.prepare("DELETE FROM worker_control_records WHERE operation = 'final_status'").run();
      });

      await queueNanoHostHarnessOperation(coreDb, {
        body,
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        timestamp: now,
      });
      await expect(
        queueNanoHostHarnessOperation(coreDb, {
          body,
          harnessInstanceId: 'harness-1',
          operation: 'turn.interrupt',
          timestamp: now,
        })
      ).rejects.toThrow(/unsettled/i);
      recordFinalStatus(coreDb, 'completed', 'completed');
      expect(harnessOperation(coreDb)).toEqual({ operation: 'turn.interrupt', state: 'queued' });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM harness_instance_records').get()
        )
      ).toEqual({ count: 1 });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('copies measured image digest onto a new binding and retains it after sandbox_runtime_records deletion', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-measured-identity-')));
    const imageDigest = `sha256:${'f'.repeat(64)}`;
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT image_digest AS imageDigest FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ?'
            )
            .get('agent-session-binding-1')
        )
      ).toEqual({ imageDigest });
      await removeNanoHostSandboxRuntimeForHarness(await fixtureHarnessWriter(coreDb), 'harness-1');
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 0 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-1')
        )
      ).toBe(imageDigest);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('copies measured image digest onto a binding that reuses an existing Harness', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-measured-reuse-')));
    const imageDigest = `sha256:${'f'.repeat(64)}`;
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'c'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-2'),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-2'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT agent_session_runtime_binding_id AS bindingId, image_digest AS imageDigest
             FROM agent_session_runtime_bindings ORDER BY agent_session_runtime_binding_id`
            )
            .all()
        )
      ).toEqual([
        { bindingId: 'agent-session-binding-1', imageDigest },
        { bindingId: 'agent-session-binding-2', imageDigest },
      ]);
      await removeNanoHostSandboxRuntimeForHarness(await fixtureHarnessWriter(coreDb), 'harness-1');
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 0 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-1')
        )
      ).toBe(imageDigest);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-2')
        )
      ).toBe(imageDigest);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records a new measured digest for a rebound derived binding id so grouping false-splits', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-measured-split-')));
    const digestA = `sha256:${'a'.repeat(64)}`;
    const digestB = `sha256:${'b'.repeat(64)}`;
    const bindingInput = {
      agentSessionCompatibilityKey: 'b'.repeat(64),
      agentSessionId: testEntityId('as', 'agent-session-1'),
      agentSessionRuntimeBindingId: 'agent-session-binding-1',
      effectiveSetupGeneration: 1,
      harnessInstanceId: 'harness-1',
      threadId: testEntityId('th', 'thread-1'),
      workspaceId: testEntityId('ws', 'workspace-1'),
    } as const;
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: digestA,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        ...bindingInput,
        timestamp: now,
      });
      await removeNanoHostSandboxRuntimeForHarness(await fixtureHarnessWriter(coreDb), 'harness-1');
      await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: digestB,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: '2098-08-21T00:00:01.000Z',
      });
      await expect(
        openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
          ...bindingInput,
          timestamp: '2098-08-21T00:00:01.000Z',
        })
      ).resolves.toBeUndefined();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
        )
      ).toEqual({ count: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM agent_session_runtime_bindings').get()
        )
      ).toEqual({ count: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT image_digest AS imageDigest FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ?'
            )
            .get('agent-session-binding-1')
        )
      ).toEqual({ imageDigest: digestB });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-1')
        )
      ).toBe(digestB);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          listNanoHostMeasuredHarnessIdentities({ sqlite }, 'agent-session-binding-1')
        )
      ).toEqual([digestA, digestB]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not collapse two binaries that share an author label into one measured identity', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-harness-measured-no-merge-')));
    const digestA = `sha256:${'a'.repeat(64)}`;
    const digestB = `sha256:${'b'.repeat(64)}`;
    try {
      applyMigrations(coreDb);
      await seedRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-1',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-1',
        imageDigest: digestA,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-1',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-1',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-2',
        harnessCompatibilityKey: 'e'.repeat(64),
        harnessInstanceId: 'harness-2',
        imageDigest: digestB,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-2',
        sandboxCompatibilityKey: 'c'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-2',
        sandboxRuntimeId: 'sandbox-runtime-2',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: testEntityId('th', 'thread-1'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'f'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-2'),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-2',
        threadId: testEntityId('th', 'thread-2'),
        timestamp: now,
        workspaceId: testEntityId('ws', 'workspace-1'),
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-1')
        )
      ).toBe(digestA);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-2')
        )
      ).toBe(digestB);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-1')
        )
      ).not.toBe(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostMeasuredHarnessIdentity({ sqlite }, 'agent-session-binding-2')
        )
      );
    } finally {
      coreDb.sqlite.close();
    }
  });
});

/** Returns one submitted fixture Turn's exact start lineage without minted route credentials. */
function concurrentTurnStartBody(index: number): Readonly<Record<string, unknown>> {
  return {
    aepRef: `sandbox://aep/${index}`,
    contextRef: `sandbox://context/${index}`,
    agentSessionId: testEntityId('as', `agent-session-${index}`),
    agentSessionRuntimeBindingId: `agent-session-binding-${index}`,
    contextPackageId: `context-package-${index}`,
    deadline: submissionDeadline,
    leaseId: testEntityId('attempt', `lease-${index}`),
    packageSnapshotId: `package-snapshot-${index}`,
    threadId: testEntityId('th', `thread-${index}`),
    turnId: testEntityId('tu', `turn-${index}`),
    turnSequence: 0,
    workspaceId: testEntityId('ws', 'workspace-1'),
  };
}

/** Returns the exact private interrupt body before its closed purpose discriminator. */
function interruptBody(): Readonly<Record<string, unknown>> {
  return {
    agentSessionId: testEntityId('as', 'agent-session-1'),
    agentSessionRuntimeBindingId: 'agent-session-binding-1',
    leaseId: testEntityId('attempt', 'lease-1'),
    turnId: testEntityId('tu', 'turn-1'),
  };
}

/** Reads the single Harness operation slot used by interrupt compare-and-set checks. */
function harnessOperation(coreDb: ReturnType<typeof openCoreDb>): {
  operation: string;
  state: string;
} {
  const row = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        'SELECT operation, operation_state AS state FROM harness_instance_records WHERE harness_instance_id = ?'
      )
      .get('harness-1')
  );
  return row as { operation: string; state: string };
}

/** Records one accepted final status for the active fixture lineage. */
function recordFinalStatus(
  coreDb: ReturnType<typeof openCoreDb>,
  status: 'completed' | 'failed',
  stopReason: 'completed' | 'error'
): void {
  mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    writeWorkerControlAcceptedRecord(
      { sqlite },
      {
        acceptedAt: now,
        lineage: {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          packageSnapshotId: 'package-snapshot-1',
          requestId: 'request-1',
          threadId: testEntityId('th', 'thread-1'),
          turnId: testEntityId('tu', 'turn-1'),
          workspaceId: testEntityId('ws', 'workspace-1'),
        },
        operation: 'final_status',
        record: { sequence: 1, status, stopReason },
        recordKey: '1',
        sequence: 1,
      }
    )
  );
}

/** Returns the queued `session.open` body for the fixture's opening binding. */
function sessionOpenBody(): Readonly<Record<string, unknown>> {
  return {
    adapterId: 'codex',
    agentSessionCompatibilityKey: 'b'.repeat(64),
    agentSessionId: testEntityId('as', 'agent-session-1'),
    agentSessionRuntimeBindingId: 'agent-session-binding-1',
    effectiveSetupGeneration: 1,
    resume: null,
    threadId: testEntityId('th', 'thread-1'),
    workspaceId: testEntityId('ws', 'workspace-1'),
  };
}

/** Creates one Harness with an opening binding, optionally using exact recorded history identities. */
async function openOpeningBindingDb(
  prefix: string,
  nativeEnvironment?: Parameters<typeof openNanoHostAgentSessionBinding>[1]['nativeEnvironment'],
  identities?: Pick<
    Parameters<typeof openNanoHostAgentSessionBinding>[1],
    'agentSessionId' | 'threadId' | 'workspaceId'
  >,
  sandboxRuntimeId = 'sandbox-runtime-1'
): Promise<ReturnType<typeof openCoreDb>> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  await seedRuntimeTarget(coreDb);
  await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
    maxActiveTurns: 1,
    adapterId: 'codex',
    adapterVersion: '0.153.4',
    harnessBindingRef: 'harness-binding-1',
    harnessCompatibilityKey: 'd'.repeat(64),
    harnessInstanceId: 'harness-1',
    imageDigest: `sha256:${'f'.repeat(64)}`,
    originPhysicalEpoch: physicalEpoch,
    sandboxBindingRef: 'sandbox-binding-1',
    sandboxCompatibilityKey: 'a'.repeat(64),
    sandboxIntegrationBindingRef: 'integration-binding-1',
    sandboxRuntimeId,
    runtimeTargetId: 'nanohost-a1',
    timestamp: now,
  });
  await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
    nativeEnvironment,
    agentSessionCompatibilityKey: 'b'.repeat(64),
    agentSessionId: identities?.agentSessionId ?? testEntityId('as', 'agent-session-1'),
    agentSessionRuntimeBindingId: 'agent-session-binding-1',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness-1',
    threadId: identities?.threadId ?? testEntityId('th', 'thread-1'),
    timestamp: now,
    workspaceId: identities?.workspaceId ?? testEntityId('ws', 'workspace-1'),
  });
  return coreDb;
}

/** Creates one settled turn.start whose binding and lease identify an active Turn. */
async function openActiveTurnDb(
  prefix: string,
  maxActiveTurns = 1
): Promise<ReturnType<typeof openCoreDb>> {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), prefix)));
  applyMigrations(coreDb);
  await seedRuntimeTarget(coreDb);
  await createTestHarnessOnReadySandbox(coreDb, await fixtureHarnessWriter(coreDb), {
    maxActiveTurns,
    adapterId: 'codex',
    adapterVersion: '0.153.4',
    harnessBindingRef: 'harness-binding-1',
    harnessCompatibilityKey: 'd'.repeat(64),
    harnessInstanceId: 'harness-1',
    imageDigest: `sha256:${'f'.repeat(64)}`,
    originPhysicalEpoch: physicalEpoch,
    sandboxBindingRef: 'sandbox-binding-1',
    sandboxCompatibilityKey: 'a'.repeat(64),
    sandboxIntegrationBindingRef: 'integration-binding-1',
    sandboxRuntimeId: 'sandbox-runtime-1',
    runtimeTargetId: 'nanohost-a1',
    timestamp: now,
  });
  await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
    agentSessionCompatibilityKey: 'b'.repeat(64),
    agentSessionId: testEntityId('as', 'agent-session-1'),
    agentSessionRuntimeBindingId: 'agent-session-binding-1',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness-1',
    threadId: testEntityId('th', 'thread-1'),
    timestamp: now,
    workspaceId: testEntityId('ws', 'workspace-1'),
  });
  await seedSubmittedAttempt(coreDb);
  const tokens = [1, 2, 3].map((value) => Buffer.alloc(32, value).toString('base64url'));
  await queueNanoHostHarnessOperation(coreDb, {
    body: {
      aepRef: 'sandbox://aep/1',
      agentSessionId: testEntityId('as', 'agent-session-1'),
      agentSessionRuntimeBindingId: 'agent-session-binding-1',
      contextPackageId: 'context-package-1',
      contextRef: 'sandbox://context/1',
      deadline: submissionDeadline,
      leaseId: testEntityId('attempt', 'lease-1'),
      packageSnapshotId: 'package-snapshot-1',
      threadId: testEntityId('th', 'thread-1'),
      turnId: testEntityId('tu', 'turn-1'),
      turnSequence: 0,
      workspaceId: testEntityId('ws', 'workspace-1'),
    },
    harnessInstanceId: 'harness-1',
    operation: 'turn.start',
    timestamp: now,
    routeToken: () => tokens.shift()!,
  });
  const command = await dispatchNanoHostHarnessOperation(coreDb, {
    sandboxIntegrationBindingRef: 'integration-binding-1',
    now: () => now,
  });
  await settleNanoHostHarnessOperation(coreDb, {
    sandboxIntegrationBindingRef: 'integration-binding-1',
    result: {
      body: { nativeHandleDigest: null, nativeHandleState: 'pending', state: 'started' },
      disposition: 'succeeded',
      harnessInstanceId: 'harness-1',
      operationId: command!.operationId,
      schemaVersion: 2,
      sequence: 0,
    },
    timestamp: now,
  });
  await consumeFixtureWorkspaceResult(coreDb);
  return coreDb;
}

/** Establishes exact authorized submitted Native attempt lineage for private Harness operations. */
async function seedSubmittedAttempt(
  coreDb: ReturnType<typeof openCoreDb>,
  index = 1
): Promise<void> {
  const ownerUserId = 'usr_00000000-0000-7bb1-ad15-a58cc38146bf';
  coreDb.sqlite
    .prepare(`INSERT INTO users
    (id, display_name, email, email_verified, created_at, updated_at, kind, status)
    VALUES (?, 'Harness fixture', 'harness@example.invalid', 0, ?, ?, 'human', 'active') ON CONFLICT(id) DO NOTHING`)
    .run(ownerUserId, Date.parse(now), Date.parse(now));
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: testEntityId('ws', 'workspace-1'),
    ownerUserId,
  });
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    now: () => now,
    queueEntryId: `queue-${index}`,
    requestId: `request-${index}`,
    requestedAgentId: 'agent-1',
    threadId: testEntityId('th', `thread-${index}`),
    triggerActor: { id: 'usr_00000000-0000-7bb1-ad15-a58cc38146bf', kind: 'user' },
    turnId: testEntityId('tu', `turn-${index}`),
    inputRef: schedulerFixtureInput(
      testEntityId('ws', 'workspace-1'),
      testEntityId('tu', `turn-${index}`),
      'Wait for a human decision'
    ),
    workspaceId: testEntityId('ws', 'workspace-1'),
  });
  const attempt = recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', `lease-${index}`),
    agentSessionId: testEntityId('as', `agent-session-${index}`),
    inputRef: `package-snapshot-${index}`,
    bindingRef: testEntityId('tu', `turn-route-binding-${index}`),
    sessionCompatibilityKey: 'b'.repeat(64),
    now: () => now,
  });
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: {
      agentSessionId: testEntityId('as', `agent-session-${index}`),
      backendKind: 'openshell',
      backendSessionId: `nanohost-sandbox-fixture-${index}`,
      deploymentId: 'deployment-a1',
      packageSnapshotId: `package-snapshot-${index}`,
      runtimeTargetId: 'nanohost-a1',
      stagingDirectoryRef: `worker-staging/fixture-${index}`,
      transientProviderInstanceId: null,
    },
    backendVersion: null,
    backendLineage: {
      kind: 'reference',
      imageRef: `ghcr.io/openkit/worker@sha256:${'f'.repeat(64)}`,
    },
    lineage: {
      workspaceId: testEntityId('ws', 'workspace-1'),
      threadId: testEntityId('th', `thread-${index}`),
      turnId: testEntityId('tu', `turn-${index}`),
    },
    now: () => now,
    sandboxBindingRef: testEntityId('tu', `turn-route-binding-${index}`),
  });
  const owner = await fixtureHarnessWriter(coreDb);
  await owner.backendSession({
    kind: 'transition',
    attemptId: attempt.attemptId,
    fromState: 'materializing',
    toState: 'materialized',
    observedAt: now,
  });
  seedTestNanoHostCompletedWorkspaceHandoff(coreDb, attempt.attemptId);
  const target = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getNanoHostRuntimeTarget({ sqlite }, 'nanohost-a1')
  );
  if (!target) throw new Error('Submitted fixture requires its exact Native RuntimeTarget.');
  retainPreparedTestNanoHostSubmission(coreDb, {
    admission: entry,
    attemptId: attempt.attemptId,
    targetId: target.targetId,
    generation: String(target.connectionGeneration),
    observedAt: now,
    exclusionRefs: [`thread:${entry.threadId}`, `turn:${entry.turnId}`],
  });
}

/** Combines the exact bytes of the two files that now hold the original witness. */
function serializeFixtureAuthority(coreDb: ReturnType<typeof openCoreDb>): Buffer {
  const core = coreDb.sqlite.serialize();
  const native = readAdmittedTestNanoHost(coreDb, (sqlite) => sqlite.serialize());
  const lengths = Buffer.alloc(16);
  lengths.writeBigUInt64LE(BigInt(core.length));
  lengths.writeBigUInt64LE(BigInt(native.length), 8);
  return Buffer.concat([lengths, core, native]);
}

/** Returns the existing acknowledged Native writer for owner-local Harness operations. */
async function fixtureHarnessWriter(coreDb: ReturnType<typeof openCoreDb>) {
  return (await openAdmittedTestNanoHost(coreDb)).value.owner;
}

/** Seeds the configured RuntimeTarget that owns one private Sandbox projection. */
async function seedRuntimeTarget(coreDb: ReturnType<typeof openCoreDb>) {
  await recordTestNativeRuntimeTarget(coreDb, 'nanohost-a1', {
    deploymentId: 'deployment-a1',
    identityId: 'nanohost-a1',
    allocationAt: now,
    readyAt: now,
    physicalEpoch,
  });
}

/** Reads the exact native journal tuple independently of the production projection reader. */
function readFixtureWorkspaceConsumption(coreDb: ReturnType<typeof openCoreDb>) {
  const harness = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(`SELECT harness_binding_ref, result_json, result_fingerprint
      FROM harness_instance_records WHERE harness_instance_id = 'harness-1'`)
      .get()
  ) as { harness_binding_ref: string; result_json: string; result_fingerprint: string };
  const result = JSON.parse(harness.result_json) as {
    operationId: string;
    sequence: number;
    consumerContext?: unknown;
  };
  const rows = coreDb.sqlite
    .prepare(`SELECT s.state, s.control_json, s.invocation_json, e.phase
    FROM control_execution_steps s JOIN control_executions e ON e.id = s.execution_id
    WHERE json_extract(s.control_json, '$.definitionVersion') = 'core-harness-consume/v1'
      AND json_extract(s.invocation_json, '$.carriage.requestId') = ?
      AND json_extract(s.invocation_json, '$.carriage.bindingRef') = ?
      AND json_extract(s.invocation_json, '$.carriage.sequence') = ?`)
    .all(result.operationId, harness.harness_binding_ref, result.sequence) as {
    state: string;
    control_json: string;
    invocation_json: string;
    phase: string;
  }[];
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect(row).toMatchObject({ state: 'completed', phase: 'closed' });
  const control = JSON.parse(row.control_json);
  const { consumerContext: _context, ...original } = result;
  const fingerprint = commandInputHash(original).slice(7);
  expect(control.kind).toBe('consume-receipt');
  expect(control.inputRefs).toEqual([fingerprint]);
  expect(control.outputRefs).toEqual([fingerprint]);
  expect(control.authorityRefs).toHaveLength(1);
  const carriage = JSON.parse(row.invocation_json).carriage;
  expect(carriage).toEqual({
    operation: 'harness.consume',
    requestId: result.operationId,
    sequence: result.sequence,
    bindingRef: harness.harness_binding_ref,
  });
  return {
    harnessBindingRef: carriage.bindingRef,
    operationId: carriage.requestId,
    sequence: carriage.sequence,
    consumerReceipt: control.authorityRefs[0],
  };
}

/** Explicit external consumer double for the known Core fixture namespace only. */
async function consumeFixtureWorkspaceResult(coreDb: ReturnType<typeof openCoreDb>, turnIndex = 1) {
  await acknowledgeTestExternalWorkspaceConsumer(coreDb, {
    harnessInstanceId: 'harness-1',
    harnessBindingRef: 'harness-binding-1',
    workspaceId: testEntityId('ws', 'workspace-1'),
    turnId: testEntityId('tu', `turn-${turnIndex}`),
    timestamp: now,
  });
  return readFixtureWorkspaceConsumption(coreDb);
}

/** Reads the original close at its fixture clock through the acknowledged read-only Native peer. */
function requireFixtureLoginRemoval(
  coreDb: ReturnType<typeof openCoreDb>,
  original: Omit<
    Parameters<typeof requireNanoHostLoginRemoval>[1],
    'runtimeTargetId' | 'physicalEpoch' | 'connectionGeneration' | 'deadline'
  >
) {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(now);
    return readAdmittedTestNanoHost(coreDb, (sqlite) => {
      const target = getNanoHostRuntimeTarget({ sqlite }, 'nanohost-a1');
      if (!target?.physicalEpoch) throw new Error('Login removal fixture has no admitted target.');
      return requireNanoHostLoginRemoval(
        coreDb,
        {
          ...original,
          runtimeTargetId: target.targetId,
          physicalEpoch: target.physicalEpoch,
          connectionGeneration: target.connectionGeneration,
          deadline: submissionDeadline,
        },
        { sqlite }
      );
    });
  } finally {
    vi.useRealTimers();
  }
}

describe('private Login removal Core receipt boundary', () => {
  // Synthetic protocol ACK and the existing external consumer double prove Core bookkeeping only.
  it('requires the consumed original close, deleted binding and original ACK clock', async () => {
    const coreDb = await openActiveTurnDb('openkit-harness-login-removal-consumed-');
    onTestFinished(() => rmSync(coreDb.dataRoot, { recursive: true, force: true }));
    try {
      recordFinalStatus(coreDb, 'failed', 'error');
      const receiver = {
        harnessInstanceId: 'harness-1',
        harnessBindingRef: 'harness-binding-1',
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
      };
      expect(readNanoHostHarnessCloseReceiver(coreDb, receiver)).toEqual({
        workspaceId: testEntityId('ws', 'workspace-1'),
        threadId: testEntityId('th', 'thread-1'),
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
        },
        harnessInstanceId: 'harness-1',
        operation: 'session.close',
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      if (!command) throw new Error('Expected the canonical close command.');
      const result = {
        body: { childState: 'absent', privateState: 'absent', state: 'closed' },
        disposition: 'succeeded',
        harnessInstanceId: 'harness-1',
        operationId: command.operationId,
        schemaVersion: 2,
        sequence: command.sequence,
      } as const;
      const settlement = {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result,
        timestamp: now,
      };
      expect(await settleNanoHostHarnessOperation(coreDb, settlement)).toBe('settled');
      const removal = {
        workspaceId: testEntityId('ws', 'workspace-1'),
        threadId: testEntityId('th', 'thread-1'),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        harnessInstanceId: 'harness-1',
        operationId: command.operationId,
        sequence: command.sequence,
        completedAt: settlement.timestamp,
      };
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding({ sqlite }, removal)
        )
      ).toBeNull();
      expect(() => readNanoHostHarnessCloseReceiver(coreDb, receiver)).toThrow();
      expect(readConsumedNanoHostHarnessResult(coreDb, result) !== null).toBe(false);
      expect(() => requireFixtureLoginRemoval(coreDb, removal)).toThrow();
      await consumeFixtureWorkspaceResult(coreDb);
      expect(readConsumedNanoHostHarnessResult(coreDb, result) !== null).toBe(true);
      expect(readConsumedNanoHostHarnessResult(coreDb, result)).toEqual({
        operations: ['session.close'],
        receiver: { workspaceId: removal.workspaceId, threadId: removal.threadId },
        close: {
          agentSessionId: removal.agentSessionId,
          agentSessionRuntimeBindingId: removal.agentSessionRuntimeBindingId,
        },
      });
      expect(requireFixtureLoginRemoval(coreDb, removal)).toBe(settlement.timestamp);
      expect(() =>
        requireFixtureLoginRemoval(coreDb, {
          ...removal,
          workspaceId: testEntityId('ws', 'workspace-2'),
        })
      ).toThrow();
      expect(() =>
        requireFixtureLoginRemoval(coreDb, {
          ...removal,
          threadId: testEntityId('th', 'thread-2'),
        })
      ).toThrow();
      expect(() =>
        requireFixtureLoginRemoval(coreDb, {
          ...removal,
          sequence: command.sequence + 1,
        })
      ).toThrow();
      await drainNanoHostHarnessAdmission(await fixtureHarnessWriter(coreDb), {
        harnessBindingRef: 'harness-binding-1',
        timestamp: '2098-08-21T00:00:01.000Z',
      });
      expect(() => requireFixtureLoginRemoval(coreDb, removal)).toThrow();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('refuses an old consumed close after a successor binds the same Workspace Thread', async () => {
    const coreDb = await openOpeningBindingDb('openkit-harness-login-removal-aba-');
    try {
      await queueNanoHostHarnessOperation(coreDb, {
        body: {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
        },
        harnessInstanceId: 'harness-1',
        operation: 'session.close',
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      if (!command) throw new Error('Expected the canonical close command.');
      const result = {
        body: { childState: 'absent', privateState: 'absent', state: 'closed' },
        disposition: 'succeeded',
        harnessInstanceId: 'harness-1',
        operationId: command.operationId,
        schemaVersion: 2,
        sequence: command.sequence,
      } as const;
      const settlement = {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result,
        timestamp: now,
      };
      expect(await settleNanoHostHarnessOperation(coreDb, settlement)).toBe('settled');
      const removal = {
        workspaceId: testEntityId('ws', 'workspace-1'),
        threadId: testEntityId('th', 'thread-1'),
        agentSessionId: testEntityId('as', 'agent-session-1'),
        agentSessionRuntimeBindingId: 'agent-session-binding-1',
        harnessInstanceId: 'harness-1',
        operationId: command.operationId,
        sequence: command.sequence,
        completedAt: settlement.timestamp,
      };
      expect(readConsumedNanoHostHarnessResult(coreDb, result) !== null).toBe(true);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding({ sqlite }, removal)
        )
      ).toBeNull();
      expect(requireFixtureLoginRemoval(coreDb, removal)).toBe(settlement.timestamp);
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(coreDb), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: testEntityId('as', 'agent-session-2'),
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-1',
        threadId: removal.threadId,
        timestamp: settlement.timestamp,
        workspaceId: removal.workspaceId,
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding({ sqlite }, removal)
        )?.agentSessionId
      ).toBe(testEntityId('as', 'agent-session-2'));
      expect(() => requireFixtureLoginRemoval(coreDb, removal)).toThrow();
    } finally {
      coreDb.sqlite.close();
    }
  });
});

// ORACLE-STORE S5: DX Physical Receipt Consumption; Core owns idle lifecycle work.
// External Harness results are modeled; Core settlement, binding deletion and cold reads are real.
describe('ORACLE S5 Harness consumption authority', () => {
  it.each(['idle', 'active', 'open-history', 'closing-history', 'closed-history'] as const)(
    'preserves exact idle-close authority across reopen (%s)',
    async (state) => {
      let db =
        state === 'idle'
          ? await openOpeningBindingDb('oracle-s5-idle-')
          : await openActiveTurnDb('oracle-s5-history-');
      const root = db.dataRoot;
      try {
        if (state !== 'idle') recordFinalStatus(db, 'failed', 'error');
        if (state.endsWith('-history')) {
          // Fault injection after real owner-produced history: clearing current pointers must
          // never hide an unresolved prior attempt from the Core idle consumer.
          await seedAdmittedTestNanoHost(db, (sqlite) => {
            sqlite
              .prepare(`UPDATE agent_session_runtime_bindings
            SET current_turn_id=NULL,current_attempt_id=NULL,lifecycle_state='open'`)
              .run();
          });
          db.sqlite
            .prepare('UPDATE scheduler_execution_attempts SET phase=?')
            .run(state.split('-')[0]);
        }
        const expectedConsumed = state === 'idle' || state === 'closed-history';
        await queueNanoHostHarnessOperation(db, {
          harnessInstanceId: 'harness-1',
          operation: 'session.close',
          timestamp: now,
          body: {
            agentSessionId: testEntityId('as', 'agent-session-1'),
            agentSessionRuntimeBindingId: 'agent-session-binding-1',
          },
        });
        const command = await dispatchNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          now: () => now,
        });
        if (!command) throw new Error('The real close owner did not dispatch.');
        const result = {
          schemaVersion: 2,
          harnessInstanceId: command.harnessInstanceId,
          operationId: command.operationId,
          sequence: command.sequence,
          disposition: 'succeeded',
          body: { state: 'closed', privateState: 'absent', childState: 'absent' },
        } as const;
        const settlement = {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result,
          timestamp: now,
        };
        expect(await settleNanoHostHarnessOperation(db, settlement)).toBe('settled');
        const removal = {
          workspaceId: testEntityId('ws', 'workspace-1'),
          threadId: testEntityId('th', 'thread-1'),
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          harnessInstanceId: command.harnessInstanceId,
          operationId: command.operationId,
          sequence: command.sequence,
          completedAt: now,
        };
        expect(
          readAdmittedTestNanoHost(db, (sqlite) =>
            readNanoHostThreadAgentSessionBinding({ sqlite }, removal)
          )
        ).toBeNull();
        db.sqlite.close();
        db = openCoreDb(root);
        expect(readConsumedNanoHostHarnessResult(db, result) !== null).toBe(expectedConsumed);
        if (expectedConsumed) {
          expect(requireFixtureLoginRemoval(db, removal)).toBe(now);
          expect(() =>
            requireFixtureLoginRemoval(db, { ...removal, sequence: command.sequence + 1 })
          ).toThrow();
          expect(() =>
            requireFixtureLoginRemoval(db, { ...removal, threadId: testEntityId('th', 'foreign') })
          ).toThrow();
        } else {
          expect(() => requireFixtureLoginRemoval(db, removal)).toThrow();
        }
        expect(await settleNanoHostHarnessOperation(db, settlement)).toBe('replayed');
        expect(readConsumedNanoHostHarnessResult(db, result) !== null).toBe(expectedConsumed);
      } finally {
        if (db.sqlite.open) db.sqlite.close();
      }
    }
  );

  it('retains one Core journal acknowledgement for an idle close without a Turn', async () => {
    const db = await openOpeningBindingDb('oracle-s5-idle-journal-');
    try {
      await queueNanoHostHarnessOperation(db, {
        harnessInstanceId: 'harness-1',
        operation: 'session.close',
        timestamp: now,
        body: {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
        },
      });
      const command = await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      if (!command) throw new Error('The real idle close did not dispatch.');
      const result = {
        schemaVersion: 2,
        harnessInstanceId: command.harnessInstanceId,
        operationId: command.operationId,
        sequence: command.sequence,
        disposition: 'succeeded',
        body: { state: 'closed', privateState: 'absent', childState: 'absent' },
      } as const;
      const settlement = {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result,
        timestamp: now,
      };
      await settleNanoHostHarnessOperation(db, settlement);
      expect(readConsumedNanoHostHarnessResult(db, result)).not.toBeNull();
      const readAcknowledgements = () =>
        db.sqlite
          .prepare(
            "SELECT state,control_json FROM control_execution_steps WHERE json_extract(control_json,'$.kind')='consume-receipt'"
          )
          .all();
      const acknowledgement = readAcknowledgements();
      // S5 moves durable consumption to the existing journal; no historical Turn supplies authority.
      expect(acknowledgement).toHaveLength(1);
      expect(acknowledgement).toEqual([expect.objectContaining({ state: 'completed' })]);
      expect(await settleNanoHostHarnessOperation(db, settlement)).toBe('replayed');
      expect(readAcknowledgements()).toEqual(acknowledgement);
    } finally {
      db.sqlite.close();
    }
  });

  it('keeps settled result bytes immutable when its Workspace acknowledgement commits', async () => {
    const db = await openActiveTurnDb('oracle-s5-immutable-');
    onTestFinished(() => rmSync(db.dataRoot, { recursive: true, force: true }));
    try {
      await queueNanoHostHarnessOperation(db, {
        harnessInstanceId: 'harness-1',
        operation: 'turn.interrupt',
        body: { ...interruptBody(), purpose: 'interrupt' },
        timestamp: now,
      });
      const command = await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        now: () => now,
      });
      if (!command) throw new Error('The real interrupt owner did not dispatch.');
      const result = {
        schemaVersion: 2,
        harnessInstanceId: command.harnessInstanceId,
        operationId: command.operationId,
        sequence: command.sequence,
        disposition: 'succeeded',
        body: { state: 'interrupted' },
      } as const;
      await settleNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
        result,
        timestamp: now,
      });
      const readOriginal = () =>
        readAdmittedTestNanoHost(db, (sqlite) =>
          sqlite
            .prepare(
              'SELECT result_json,result_fingerprint FROM harness_instance_records WHERE harness_instance_id=?'
            )
            .get(command.harnessInstanceId)
        );
      const original = readOriginal();
      expect(readConsumedNanoHostHarnessResult(db, result)).toBeNull();
      // This existing double represents only the external Workspace ACK, not its transaction.
      await acknowledgeTestExternalWorkspaceConsumer(db, {
        harnessInstanceId: command.harnessInstanceId,
        harnessBindingRef: 'harness-binding-1',
        workspaceId: testEntityId('ws', 'workspace-1'),
        turnId: testEntityId('tu', 'turn-1'),
        timestamp: now,
      });
      expect(readConsumedNanoHostHarnessResult(db, result)).not.toBeNull();
      expect(readOriginal()).toEqual(original);
      await acknowledgeTestExternalWorkspaceConsumer(db, {
        harnessInstanceId: command.harnessInstanceId,
        harnessBindingRef: 'harness-binding-1',
        workspaceId: testEntityId('ws', 'workspace-1'),
        turnId: testEntityId('tu', 'turn-1'),
        timestamp: now,
      });
      expect(readOriginal()).toEqual(original);
    } finally {
      db.sqlite.close();
    }
  });

  it('S4P W5 — isolates slot turnover A to B across reused provider address, stale drain/restore, env-check, Harness result and foreign storage participant', async () => {
    const {
      activateWorkerStorageAttachment,
      admitWorkerStorageContributor,
      createAndReserveWorkerStorageAttachment,
      getWorkerStorageBinding,
      releaseWorkerStorageAttachment,
      reserveWorkerStorageAttachment,
    } = await import('./worker-storage-bindings.js');
    const { createSchedulerExecutionAttempt, requireSchedulerExecutionAttempt } = await import(
      './execution-attempt-records.js'
    );
    const { ensureLocalUser } = await import('../test-support/local-user.js');
    const { openWorkspaceDb } = await import('../storage/db.js');
    const { applyScopedMigrations } = await import('../storage/migrate.js');

    const db = await openOpeningBindingDb('openkit-s4p-w5-turnover-');
    try {
      const ownerUserId = ensureLocalUser(db);
      const workspaceId = testEntityId('ws', 'workspace-1');
      const wsDb = openWorkspaceDb(db.dataRoot, workspaceId);
      applyScopedMigrations(wsDb);
      wsDb.sqlite.close();
      recordWorkspaceOwnerMembership({ coreDb: db, workspaceId, ownerUserId });

      // Run A on slot 1: open session, capture A's operation identity, then retire A's Sandbox.
      await queueNanoHostHarnessOperation(db, {
        body: sessionOpenBody(),
        harnessInstanceId: 'harness-1',
        operation: 'session.open',
        timestamp: now,
      });
      const commandA = (await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      }))!;
      const resultA = {
        schemaVersion: 2 as const,
        harnessInstanceId: commandA.harnessInstanceId,
        operationId: commandA.operationId,
        sequence: commandA.sequence,
        disposition: 'succeeded' as const,
        body: {
          state: 'open' as const,
          nativeHandleState: 'pending' as const,
          nativeHandleDigest: null,
          maxActiveTurns: 1,
        },
      };
      expect(
        await settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: resultA,
          timestamp: now,
        })
      ).toBe('settled');

      // Attach storage binding under A (generation 1), then release it cleanly before B reuses the slot.
      const { currentAdmittedTestNanoHostOwner } = await import(
        '../test-support/admitted-nanohost.js'
      );
      const nativeOwner = currentAdmittedTestNanoHostOwner(db)!;
      const targetRead = nativeOwner.readRuntimeTarget('nanohost-a1');
      if (targetRead.state !== 'ready' || !targetRead.value) {
        throw new Error('Fixture target nanohost-a1 is unavailable.');
      }
      const turnA = testEntityId('tu', 's4p-w5-turn-a');
      const entryA = createSchedulerAdmissionEntry(db, {
        backendId: 'nanohost',
        queueEntryId: 'queue_s4p_w5_a',
        requestedAgentId: 'agent-codex',
        threadId: testEntityId('th', 'thread-1'),
        triggerActor: { kind: 'user', id: ownerUserId },
        turnId: turnA,
        inputRef: schedulerFixtureInput(workspaceId, turnA, 'Slot A'),
        workspaceId,
      });
      const attemptA = createSchedulerExecutionAttempt(db, {
        entry: entryA,
        preparationInput: { admission: entryA },
      });
      const ownerA = {
        attemptId: attemptA.attemptId,
        target: targetRead.value,
        read: nativeOwner.read,
        write: nativeOwner.writeStorageAttachment,
        authorizeContributor: () => true,
        isCurrentAttempt: () =>
          requireSchedulerExecutionAttempt(db, attemptA.attemptId).phase === 'open',
      };
      const layout = {
        family: 'hf_publicFixture',
        gid: 1000,
        platform: { architecture: 'amd64' as const, os: 'linux' as const },
        targets: [{ target: '/workspace' }, { target: '/sandbox' }],
        uid: 1000,
        version: '1',
        workingDirectory: '/tmp/openkit-bootstrap',
      };
      const storageA = await createAndReserveWorkerStorageAttachment(
        db,
        {
          agentSessionId: testEntityId('as', 'agent-session-1'),
          authorizeContributor: () => true,
          deploymentId: targetRead.value.deploymentId,
          layout,
          now,
          purpose: 'work',
          responsibleUserId: ownerUserId,
          runtimeTargetId: targetRead.value.targetId,
          threadId: testEntityId('th', 'thread-1'),
          workspaceId,
        },
        ownerA
      );
      await activateWorkerStorageAttachment(
        db,
        {
          attachmentGeneration: storageA.attachmentGeneration,
          expectedRevision: storageA.revision,
          sandboxBindingRef: 'sandbox-binding-1',
          storageRef: storageA.storageRef,
          targets: storageA.targets.map((target) => ({ ...target, initialized: true })),
        },
        ownerA
      );
      const releasedA = await releaseWorkerStorageAttachment(
        db,
        {
          attachmentGeneration: storageA.attachmentGeneration,
          cleanupProved: true,
          expectedRevision: storageA.revision + 1,
          sandboxBindingRef: 'sandbox-binding-1',
          storageRef: storageA.storageRef,
        },
        nativeOwner.releaseIdleSandboxStorage
      );
      await removeNanoHostSandboxRuntimeForHarness(await fixtureHarnessWriter(db), 'harness-1');

      // Turnover to B: reuse the exact provider integration address ('integration-binding-1')
      // with a new incarnation ('sandbox-runtime-2' / 'harness-2'), new session binding, and storage generation 2.
      await createTestHarnessOnReadySandbox(db, await fixtureHarnessWriter(db), {
        maxActiveTurns: 1,
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-2',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-2',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: 'sandbox-binding-2',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-1',
        sandboxRuntimeId: 'sandbox-runtime-2',
        runtimeTargetId: 'nanohost-a1',
        timestamp: now,
      });
      const sessionB = testEntityId('as', 'agent-session-2');
      const threadB = testEntityId('th', 'thread-2');
      await openNanoHostAgentSessionBinding(await fixtureHarnessWriter(db), {
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: sessionB,
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 2,
        harnessInstanceId: 'harness-2',
        threadId: threadB,
        timestamp: now,
        workspaceId,
      });
      const storageB = await reserveWorkerStorageAttachment(
        db,
        {
          agentSessionId: sessionB,
          authorizeContributor: () => true,
          expectedRevision: releasedA.revision,
          layout,
          now,
          purpose: 'work',
          responsibleUserId: ownerUserId,
          runtimeTargetId: targetRead.value.targetId,
          storageRef: storageA.storageRef,
          threadId: threadB,
          workspaceId,
        },
        ownerA
      );
      await activateWorkerStorageAttachment(
        db,
        {
          attachmentGeneration: storageB.attachmentGeneration,
          expectedRevision: storageB.revision,
          sandboxBindingRef: 'sandbox-binding-2',
          storageRef: storageB.storageRef,
          targets: storageB.targets.map((target) => ({ ...target, initialized: true })),
        },
        ownerA
      );
      const openBodyB = {
        ...sessionOpenBody(),
        agentSessionId: sessionB,
        agentSessionRuntimeBindingId: 'agent-session-binding-2',
        effectiveSetupGeneration: 2,
        threadId: threadB,
        workspaceId,
      };
      await queueNanoHostHarnessOperation(db, {
        body: openBodyB,
        harnessInstanceId: 'harness-2',
        operation: 'session.open',
        timestamp: now,
      });
      const commandB = (await dispatchNanoHostHarnessOperation(db, {
        sandboxIntegrationBindingRef: 'integration-binding-1',
      }))!;
      expect(commandB.harnessInstanceId).toBe('harness-2');

      const snapshotB = () =>
        readAdmittedTestNanoHost(db, (sqlite) => ({
          sandboxes: sqlite
            .prepare('SELECT * FROM sandbox_runtime_records ORDER BY sandbox_runtime_id')
            .all(),
          harnesses: sqlite
            .prepare('SELECT * FROM harness_instance_records ORDER BY harness_instance_id')
            .all(),
          bindings: sqlite
            .prepare(
              'SELECT * FROM agent_session_runtime_bindings ORDER BY agent_session_runtime_binding_id'
            )
            .all(),
          storage: getWorkerStorageBinding({ sqlite }, { storageRef: storageB.storageRef }),
        }));
      const beforeStale = snapshotB();

      // 1. Stale drain/restore targeting A's retired Sandbox and Harness must refuse without touching B.
      await expect(
        drainNanoHostSandboxAdmission(await fixtureHarnessWriter(db), {
          reason: 'stale-drain-a',
          sandboxRuntimeId: 'sandbox-runtime-1',
          timestamp: now,
        })
      ).rejects.toThrow();
      await expect(
        drainNanoHostHarnessAdmission(await fixtureHarnessWriter(db), {
          harnessInstanceId: 'harness-1',
          reason: 'stale-drain-a',
          timestamp: now,
        })
      ).rejects.toThrow();
      await expect(
        nativeOwner.harnessLifecycle({
          kind: 'sandbox.restore-admission',
          sandboxRuntimeId: 'sandbox-runtime-1',
          timestamp: now,
        })
      ).rejects.toThrow();

      // 2. Stale environment-check update targeting A's removed binding or wrong generation must refuse.
      await expect(
        nativeOwner.harnessLifecycle({
          kind: 'session-binding.append-check-version',
          agentSessionRuntimeBindingId: 'agent-session-binding-1',
          checkVersion: 'chk_stale_a',
          expectedVersionCount: 0,
          timestamp: now,
        })
      ).rejects.toThrow();
      await expect(
        nativeOwner.harnessLifecycle({
          kind: 'session-binding.append-check-version',
          agentSessionRuntimeBindingId: 'agent-session-binding-2',
          checkVersion: 'chk_wrong_gen',
          expectedVersionCount: 99,
          timestamp: now,
        })
      ).rejects.toThrow();

      // 3. Stale Harness result from A on the reused integration address must refuse without touching B.
      await expect(
        settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: resultA,
          timestamp: now,
        })
      ).rejects.toThrow();

      // 4. Stale / foreign storage participant and stale release callback from A at the writer boundary must refuse.
      await expect(
        releaseWorkerStorageAttachment(
          db,
          {
            attachmentGeneration: storageA.attachmentGeneration,
            cleanupProved: true,
            expectedRevision: storageB.revision + 1,
            sandboxBindingRef: 'sandbox-binding-1',
            storageRef: storageB.storageRef,
          },
          nativeOwner.releaseIdleSandboxStorage
        )
      ).rejects.toThrow();
      await expect(
        admitWorkerStorageContributor(
          db,
          {
            authorizeContributor: () => true,
            expectedRevision: storageA.revision,
            layout,
            purpose: 'work',
            responsibleUserId: ownerUserId,
            storageRef: storageB.storageRef,
            threadId: testEntityId('th', 'foreign-thread'),
            workspaceId,
          },
          ownerA
        )
      ).rejects.toThrow();

      // B's occupancy, bytes, binding, lease and decision remain bit-for-bit unchanged.
      expect(snapshotB()).toEqual(beforeStale);

      // Matching result for B settles exactly once; exact replay returns 'replayed'.
      const resultB = {
        schemaVersion: 2 as const,
        harnessInstanceId: commandB.harnessInstanceId,
        operationId: commandB.operationId,
        sequence: commandB.sequence,
        disposition: 'succeeded' as const,
        body: {
          state: 'open' as const,
          nativeHandleState: 'pending' as const,
          nativeHandleDigest: null,
          maxActiveTurns: 1,
        },
      };
      expect(
        await settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: resultB,
          timestamp: now,
        })
      ).toBe('settled');
      const afterSettleB = snapshotB();
      expect(
        await settleNanoHostHarnessOperation(db, {
          sandboxIntegrationBindingRef: 'integration-binding-1',
          result: resultB,
          timestamp: now,
        })
      ).toBe('replayed');
      expect(snapshotB()).toEqual(afterSettleB);
    } finally {
      db.sqlite.close();
    }
  });
});
