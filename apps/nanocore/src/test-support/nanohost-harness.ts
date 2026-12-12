import type { AdmittedNanoHostHarnessTurnLifecycle } from '../runtime/nanohost-harness.js';
import type { NanoHostParticipantOwner } from '../runtime/nanohost-harness-records.js';
import type { CoreDb } from '../storage/db.js';
import {
  closeSandboxParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  settleP3UnknownOperationInTransaction,
  settleParticipantRun,
  withdrawOrContradictP3InspectionInTransaction,
} from '../storage/sandbox-participant-native.js';
import { reopenAdmittedTestNanoHost } from './admitted-nanohost.js';
import { testEntityId } from './entity-ids.js';

/** The same SandboxParticipant owner the Harness lifecycle assembly passes. */
export const testNanoHostParticipantOwner: NanoHostParticipantOwner = {
  settleParticipantRun,
  joinParticipant: (sqlite, input) => joinSandboxParticipantInTransaction(sqlite, input),
  closeParticipant: (sqlite, input) => closeSandboxParticipantInTransaction(sqlite, input),
  withdrawP3Inspection: (sqlite, input) =>
    withdrawOrContradictP3InspectionInTransaction(sqlite, input),
  settleP3Operation: (sqlite, input) => settleP3UnknownOperationInTransaction(sqlite, input),
};

import {
  acknowledgeTestExternalWorkspaceConsumer as acknowledgeExternal,
  queueTestPreparedHarnessOperation,
} from './execution-attempt.js';

async function harnessOwner(coreDb: CoreDb): Promise<AdmittedNanoHostHarnessTurnLifecycle> {
  return (await reopenAdmittedTestNanoHost(coreDb)).value.owner.harnessTurnLifecycle;
}

/** Queues fixture operations through the same decided owner as the configured runtime. */
export async function queueNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: Parameters<typeof queueTestPreparedHarnessOperation>[1]
) {
  return queueTestPreparedHarnessOperation(coreDb, input, await harnessOwner(coreDb));
}

/** Takes the original command from the admissible Native Integration's queue. */
export async function dispatchNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: Parameters<AdmittedNanoHostHarnessTurnLifecycle['dispatch']>[0]
) {
  return (await harnessOwner(coreDb)).dispatch(input);
}

/** Publishes the test peer's exact result through the configured Native writer. */
export async function settleNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: Parameters<AdmittedNanoHostHarnessTurnLifecycle['settle']>[0]
) {
  return (await harnessOwner(coreDb)).settle(input);
}

/** Supplies the original external Workspace ACK through the admitted Core consumer. */
export async function acknowledgeTestExternalWorkspaceConsumer(
  coreDb: CoreDb,
  input: Parameters<typeof acknowledgeExternal>[1]
) {
  return acknowledgeExternal(coreDb, input, await harnessOwner(coreDb));
}

/** Claims an isolated fixture's original worker run using the same JOIN as Harness submission. */
export function joinTestHarnessRun(
  sqlite: Parameters<typeof joinSandboxParticipantInTransaction>[0],
  input: Pick<
    Parameters<typeof joinSandboxParticipantInTransaction>[1],
    | 'workspaceId'
    | 'threadId'
    | 'agentSessionId'
    | 'attemptId'
    | 'turnId'
    | 'sandboxRuntimeId'
    | 'harnessInstanceId'
    | 'agentSessionRuntimeBindingId'
    | 'harnessSequence'
    | 'timestamp'
    | 'originalLaunchRef'
  > & { agentId?: string }
) {
  const participantId = testEntityId('sp', input.attemptId);
  joinSandboxParticipantInTransaction(sqlite, {
    ...input,
    participantId,
    dbGeneration: 1,
    agentId: input.agentId ?? 'agent_worker',
    principalId: 'fixture-principal',
    role: 'worker',
    runOccurrenceId: input.attemptId,
    physicalGroupId: input.attemptId,
    sharingGroup: input.harnessInstanceId,
    exposureDigest: 'digest',
    exposureVersion: '1',
    launchSpecDigest: 'spec',
    originalPlacementRef: input.sandboxRuntimeId,
  });
  return participantId;
}
