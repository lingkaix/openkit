import { z } from 'zod';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { WorkspaceDb } from '../storage/db.js';
import {
  readWorkspaceWorkInputInTx,
  readWorkspaceWorkInputOffMain,
  type WorkInputRef,
  type WorkspaceQueueInputScope,
} from '../storage/workspace-work-inputs-storage-ops.js';

const OUTCOME_DELIVERY_BOUND = 32;

const FrozenPendingInputManifestSchema = z
  .array(z.strictObject({ inputId: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{64}$/) }))
  .min(1)
  .max(OUTCOME_DELIVERY_BOUND);

/** Reads every original frozen member off-Main in manifest order under the admitted work owner. */
export async function readFrozenSchedulerInputOffMain(
  dataRoot: string,
  scope: Omit<WorkspaceQueueInputScope, 'originalInvocationId'>,
  manifestRef: WorkInputRef
): Promise<readonly { input: WorkInputRef; text: string }[] | null> {
  if (manifestRef.inputId !== scope.turnId) return null;
  try {
    const manifest = await readWorkspaceWorkInputOffMain(dataRoot, scope, manifestRef);
    if (!manifest || manifest.originalInvocationId !== scope.turnId) return null;
    const members = FrozenPendingInputManifestSchema.parse(JSON.parse(manifest.text));
    const seen = new Set<string>();
    const selected: { input: WorkInputRef; text: string }[] = [];
    for (const { inputId, digest } of members) {
      if (inputId === manifestRef.inputId || seen.has(inputId)) return null;
      seen.add(inputId);
      const input: WorkInputRef = { owner: manifestRef.owner, inputId, digest };
      const member = await readWorkspaceWorkInputOffMain(dataRoot, scope, input);
      if (!member || member.originalInvocationId !== manifest.originalInvocationId) return null;
      selected.push({ input, text: member.text });
    }
    return selected;
  } catch {
    return null;
  }
}

/** Reads every original frozen member inside an active confined `StorageReadTx`. */
export function readFrozenSchedulerInputInTx(
  tx: StorageReadTx,
  scope: Omit<WorkspaceQueueInputScope, 'originalInvocationId'>,
  manifestRef: WorkInputRef
): readonly { input: WorkInputRef; text: string }[] | null {
  if (manifestRef.inputId !== scope.turnId) return null;
  try {
    const manifest = readWorkspaceWorkInputInTx(tx, scope, manifestRef);
    if (!manifest || manifest.originalInvocationId !== scope.turnId) return null;
    const members = FrozenPendingInputManifestSchema.parse(JSON.parse(manifest.text));
    const seen = new Set<string>();
    const selected: { input: WorkInputRef; text: string }[] = [];
    for (const { inputId, digest } of members) {
      if (inputId === manifestRef.inputId || seen.has(inputId)) return null;
      seen.add(inputId);
      const input: WorkInputRef = { owner: manifestRef.owner, inputId, digest };
      const member = readWorkspaceWorkInputInTx(tx, scope, input);
      if (!member || member.originalInvocationId !== manifest.originalInvocationId) return null;
      selected.push({ input, text: member.text });
    }
    return selected;
  } catch {
    return null;
  }
}

/** Transitional reader for unmigrated sync callers; returns null unless a confined `StorageReadTx` is provided. */
export function readFrozenSchedulerInput(
  _dataRoot: string,
  scope: Omit<WorkspaceQueueInputScope, 'originalInvocationId'>,
  manifestRef: WorkInputRef,
  txOrDb?: StorageReadTx | WorkspaceDb
): readonly { input: WorkInputRef; text: string }[] | null {
  if (txOrDb && 'get' in txOrDb && typeof txOrDb.get === 'function') {
    return readFrozenSchedulerInputInTx(txOrDb, scope, manifestRef);
  }
  return null;
}
