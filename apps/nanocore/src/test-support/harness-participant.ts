import type { NanoHostParticipantOwner } from '../runtime/nanohost-harness-records.js';
import {
  closeSandboxParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  settleP3UnknownOperationInTransaction,
  settleParticipantRun,
  withdrawOrContradictP3InspectionInTransaction,
} from '../storage/sandbox-participant-native.js';
/** The same SandboxParticipant owner the Harness lifecycle assembly passes. */
export const testNanoHostParticipantOwner: NanoHostParticipantOwner = {
  settleParticipantRun,
  joinParticipant: (sqlite, input) => joinSandboxParticipantInTransaction(sqlite, input),
  closeParticipant: (sqlite, input) => closeSandboxParticipantInTransaction(sqlite, input),
  withdrawP3Inspection: (sqlite, input) =>
    withdrawOrContradictP3InspectionInTransaction(sqlite, input),
  settleP3Operation: (sqlite, input) => settleP3UnknownOperationInTransaction(sqlite, input),
};
