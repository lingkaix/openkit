import { sha256Hex } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import {
  createNanoHostHarnessRuntime,
  dispatchNanoHostHarnessOperation,
  harnessSlotRequest,
  openNanoHostHarnessHandle,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readNanoHostHarnessSlot,
  settleNanoHostHarnessOperation,
} from '../runtime/nanohost-harness-records.js';
import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  fenceNanoHostRuntimeTargetAfterRestart,
  mutateNanoHostRuntimeTarget,
  upsertNanoHostRuntimeTarget,
} from '../runtime/nanohost-runtime-target-records.js';
import { openCoreReadDb } from '../storage/db.js';
import { CONTROL_RECEIPT_WRITERS } from '../storage/receipt-table-writes.js';
import {
  joinSandboxParticipantInTransaction,
  settleParticipantRun,
} from '../storage/sandbox-participant-native.js';
import { testNanoHostParticipantOwner } from './harness-participant.js';
import { prepareTestReadySandbox, stopTestReadySandbox } from './sandbox-volume-records.js';

type Runtime = Parameters<typeof prepareTestReadySandbox>[1];
type Handle = Parameters<typeof openNanoHostHarnessHandle>[1];
type Claim = Parameters<typeof joinSandboxParticipantInTransaction>[1];
type Run = Parameters<typeof settleParticipantRun>[1];
type Allocation = Parameters<typeof allocateNanoHostRuntimeTargetConnectionGeneration>[1];
export const harnessWrites = {
  settleHarness(
    sqlite: Database.Database,
    {
      dataRoot,
      input,
    }: { dataRoot: string; input: Parameters<typeof settleNanoHostHarnessOperation>[1] }
  ) {
    const core = openCoreReadDb(dataRoot);
    try {
      return settleNanoHostHarnessOperation(core, input, { sqlite }, testNanoHostParticipantOwner);
    } finally {
      core.sqlite.close();
    }
  },
  idleSession(
    sqlite: Database.Database,
    {
      dataRoot,
      queued,
      claim,
    }: {
      dataRoot: string;
      queued: Parameters<typeof prepareNanoHostHarnessOperation>[0];
      claim: Claim;
    }
  ) {
    const coreDb = openCoreReadDb(dataRoot);
    const timestamp = queued.timestamp;
    try {
      const owner = { sqlite };
      joinSandboxParticipantInTransaction(sqlite, claim);
      const request = harnessSlotRequest(queued);
      queueNanoHostHarnessOperation(
        coreDb,
        {
          ...queued,
          prepared: prepareNanoHostHarnessOperation(
            { ...queued, body: request.body },
            readNanoHostHarnessSlot(coreDb, owner, request)
          ),
        },
        owner,
        testNanoHostParticipantOwner
      );
      const command = dispatchNanoHostHarnessOperation(
        coreDb,
        { sandboxIntegrationBindingRef: 'integration-binding-deletion-idle' },
        { owner, participantOwner: testNanoHostParticipantOwner }
      )!;
      if (!command) throw new Error('Expected the queued Harness command');
      const harness = sqlite
        .prepare(
          'SELECT max_active_turns AS maxActiveTurns FROM harness_instance_records WHERE harness_instance_id = ?'
        )
        .get(command.harnessInstanceId) as { readonly maxActiveTurns: number } | undefined;
      if (!harness) throw new Error('Expected the queued Harness row');
      settleNanoHostHarnessOperation(
        coreDb,
        {
          sandboxIntegrationBindingRef: 'integration-binding-deletion-idle',
          timestamp,
          result: {
            schemaVersion: 2,
            harnessInstanceId: command.harnessInstanceId,
            operationId: command.operationId,
            sequence: command.sequence,
            disposition: 'succeeded',
            body: {
              state: 'open',
              maxActiveTurns: harness.maxActiveTurns,
              nativeHandleState: 'ready',
              nativeHandleDigest: 'a'.repeat(64),
            },
          },
        },
        owner,
        testNanoHostParticipantOwner
      );
      return command;
    } finally {
      coreDb.sqlite.close();
    }
  },
  queued(
    sqlite: Database.Database,
    {
      claim,
      targetId,
      physicalEpoch,
      body,
    }: {
      claim: Claim;
      targetId: string;
      physicalEpoch: string;
      body: string;
    }
  ) {
    const {
      sandboxRuntimeId: sandboxIncarnation,
      originalLaunchRef: operationId,
      timestamp: created,
      launchId,
      workspaceId,
      threadId,
    } = claim;
    sqlite
      .prepare(`INSERT INTO sandbox_runtime_records (
      sandbox_runtime_id,runtime_target_id,origin_physical_epoch,sandbox_binding_ref,
      sandbox_integration_binding_ref,sandbox_compatibility_key,image_digest,environment_class,
      max_open_sessions,max_harnesses,max_active_turns,lifecycle_state,health_state,drain_state,
      cleanup_state,created_at,updated_at
    ) VALUES (?,?,?,'sandbox-binding','sandbox-integration','compat','image','local',
      2,2,1,'open','ready','accepting','clean',?,?)`)
      .run(sandboxIncarnation, targetId, physicalEpoch, created, created);
    sqlite
      .prepare(`INSERT INTO harness_instance_records (
      harness_instance_id,sandbox_runtime_id,harness_binding_ref,harness_compatibility_key,
      runtime_family,adapter_id,adapter_version,protocol_version,capabilities_json,
      max_open_sessions,max_active_turns,open_session_count,active_turn_count,lifecycle_state,
      drain_state,next_sequence,operation_state,operation_id,operation_sequence,operation,
      command_body_json,command_fingerprint,created_at,updated_at
    ) VALUES ('harness',?,'harness-binding','compat','local','adapter','version',1,'[]',
      2,1,1,0,'open','accepting',1,'queued',?,1,'turn.start',?,?,?,?)`)
      .run(sandboxIncarnation, operationId, body, sha256Hex(body), created, created);
    sqlite
      .prepare(`INSERT INTO harness_handles (
      harness_handle_id,harness_instance_id,launch_id,workspace_id,thread_id,
      binding_compatibility_key,effective_setup_generation,native_handle_state,
      next_turn_sequence,cleanup_state,created_at,updated_at,image_digest
    ) VALUES ('session-binding','harness',?,?,?,'compat',1,'ready',0,'clean',?,?,'image')`)
      .run(launchId, workspaceId, threadId, created, created);
    joinSandboxParticipantInTransaction(sqlite, claim);
  },
  terminal(sqlite: Database.Database, { start, end }: { start: Run; end: Run }) {
    sqlite.prepare("UPDATE harness_instance_records SET operation_state='settled'").run();
    settleParticipantRun(sqlite, start);
    settleParticipantRun(sqlite, end);
    sqlite.prepare("UPDATE harness_handles SET cleanup_state='pending'").run();
  },
  target(sqlite: Database.Database, input: Parameters<typeof mutateNanoHostRuntimeTarget>[1]) {
    return mutateNanoHostRuntimeTarget({ sqlite }, input, CONTROL_RECEIPT_WRITERS);
  },
  allocateTarget(sqlite: Database.Database, input: Allocation) {
    return allocateNanoHostRuntimeTargetConnectionGeneration({ sqlite }, input);
  },
  publishTarget(
    sqlite: Database.Database,
    input: Parameters<typeof upsertNanoHostRuntimeTarget>[1]
  ) {
    return upsertNanoHostRuntimeTarget({ sqlite }, input, CONTROL_RECEIPT_WRITERS);
  },
  fenceTarget(sqlite: Database.Database, observedAt: string) {
    return fenceNanoHostRuntimeTargetAfterRestart({ sqlite }, observedAt);
  },
  readyTarget(
    sqlite: Database.Database,
    {
      allocation,
      physicalEpoch,
      receiptStoreId,
    }: { allocation: Allocation; physicalEpoch: string; receiptStoreId: string }
  ) {
    const target = allocateNanoHostRuntimeTargetConnectionGeneration({ sqlite }, allocation);
    if (target.slotCount !== 1 && target.slotCount !== 2)
      throw new Error('Unexpected fixture slot count');
    return upsertNanoHostRuntimeTarget(
      { sqlite },
      {
        ...target,
        slotCount: target.slotCount,
        freshEmpty: true,
        physicalEpoch,
        receiptStoreId,
        predecessorFenced: true,
        ready: true,
      },
      CONTROL_RECEIPT_WRITERS
    );
  },
  register(
    sqlite: Database.Database,
    {
      runtimes,
      handles = [],
      stop,
      claim,
      run,
    }: {
      runtimes: Runtime[];
      handles?: Handle[];
      stop?: Runtime;
      claim?: Claim;
      run?: Run;
    }
  ) {
    const owner = { sqlite };
    for (const runtime of runtimes) {
      prepareTestReadySandbox(sqlite, runtime);
      createNanoHostHarnessRuntime(owner, runtime);
    }
    for (const handle of handles) openNanoHostHarnessHandle(owner, handle);
    if (claim) joinSandboxParticipantInTransaction(sqlite, claim);
    if (run) settleParticipantRun(sqlite, run);
    if (stop) stopTestReadySandbox(sqlite, stop);
  },
  harnesses(sqlite: Database.Database, runtimes: Runtime[]) {
    for (const runtime of runtimes) prepareTestReadySandbox(sqlite, runtime);
  },
};
