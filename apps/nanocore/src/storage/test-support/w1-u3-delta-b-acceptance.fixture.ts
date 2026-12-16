import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

export interface SandboxRuntimeBindingAndState {
  readonly binding: string | null;
  readonly state: string;
}

/** Reads the binding ref and lifecycle state of one Sandbox runtime record from the admitted NanoHost file. */
export function readSandboxRuntimeBindingAndState(
  coreDb: CoreDb,
  sandboxRuntimeId: string
): SandboxRuntimeBindingAndState | undefined {
  return readTestEvidence(coreDb, (sqlite) => {
    const row = sqlite
      .prepare(
        'SELECT sandbox_binding_ref AS binding, lifecycle_state AS state FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
      )
      .get(sandboxRuntimeId) as { binding: string | null; state: string } | undefined;
    return row ? { binding: row.binding, state: row.state } : undefined;
  });
}

export interface NativeHandoffOutboxRow {
  readonly handoffKind: string;
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly state: string;
  readonly completedAt: string | null;
}

/** Reads one durable handoff outbox row for a desired object from Core SQLite. */
export function readNativeHandoffOutboxRow(
  coreDb: CoreDb,
  targetId: string,
  objectId: string,
  handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding'
): NativeHandoffOutboxRow | undefined {
  const row = coreDb.sqlite
    .prepare(
      `SELECT handoff_kind AS handoffKind, original_key AS originalKey, result_digest AS resultDigest,
              state, completed_at AS completedAt
         FROM host_native_handoff_outbox
        WHERE target_id=? AND object_id=? AND handoff_kind=?`
    )
    .get(targetId, objectId, handoffKind) as NativeHandoffOutboxRow | undefined;
  return row ? { ...row } : undefined;
}
