import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  type ConcludeInput,
  instructionObligationOperations,
  type SentInstruction,
} from './turn-steer-obligation-operations.js';

const { conclude, hold } = instructionObligationOperations.ops;

/** Holds an instruction with the attempt that it is about to go to. Without this nothing is sent. */
export async function holdInstruction(
  dataRoot: string,
  attemptId: string,
  instruction: SentInstruction
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), hold, {
    caller: CORE_CALLER,
    attemptId,
    instruction,
  });
}

/** Stores that the Worker processed an instruction, or that the instruction never had an effect. */
export async function concludeInstruction(
  dataRoot: string,
  attemptId: string,
  finding: ConcludeInput['finding']
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), conclude, {
    caller: CORE_CALLER,
    attemptId,
    finding,
  });
}
