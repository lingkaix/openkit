import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  type RecordWorkerBackendSessionMaterializingInput,
  readNanoHostCreatorForSession,
  recordWorkerBackendSessionMaterializing,
} from '../runtime/worker-backend-session-records.js';
import { openCoreReadDb } from '../storage/db.js';
import {
  allocateSandboxInTransaction,
  type SandboxAllocationInput,
  settleAllocatedSandboxInTransaction,
} from '../storage/sandbox-allocation-native.js';

export type SandboxSetup =
  | {
      kind: 'resident';
      dataRoot: string;
      attemptId: string;
      session: Omit<RecordWorkerBackendSessionMaterializingInput, 'now'>;
      allocation: SandboxAllocationInput;
    }
  | { kind: 'rebind'; predecessor: string; allocation: SandboxAllocationInput }
  | { kind: 'allocate'; allocation: SandboxAllocationInput }
  | { kind: 'settle'; input: Parameters<typeof settleAllocatedSandboxInTransaction>[1] };

const { path, setup }: { path: string; setup: SandboxSetup } = workerData;
const sqlite = new Database(path, { fileMustExist: true });
function apply(job: SandboxSetup) {
  switch (job.kind) {
    case 'resident': {
      const core = openCoreReadDb(job.dataRoot);
      try {
        const owner = { sqlite };
        const anchor = recordWorkerBackendSessionMaterializing(core, job.session, {
          owner,
          attempt: requireSchedulerExecutionAttempt(core, job.attemptId),
        });
        allocateSandboxInTransaction(sqlite, job.allocation);
        settleAllocatedSandboxInTransaction(sqlite, { ...job.allocation, outcome: 'ready' });
        return readNanoHostCreatorForSession(owner, anchor);
      } finally {
        core.sqlite.close();
      }
    }
    case 'rebind': {
      const changed = sqlite
        .prepare(
          'UPDATE sandbox_runtime_records SET sandbox_binding_ref = ? WHERE sandbox_binding_ref = ? AND sandbox_runtime_id = ?'
        )
        .run(`retired-${job.predecessor}`, job.allocation.sandboxBindingRef, job.predecessor);
      if (changed.changes !== 1) throw new Error('Expected exactly one predecessor');
      allocateSandboxInTransaction(sqlite, job.allocation);
      return;
    }
    case 'allocate':
      allocateSandboxInTransaction(sqlite, job.allocation);
      return;
    case 'settle':
      settleAllocatedSandboxInTransaction(sqlite, job.input);
      return;
  }
}
try {
  sqlite.pragma('synchronous = FULL');
  const result = sqlite.transaction(apply).immediate(setup);
  parentPort!.postMessage(result);
} finally {
  sqlite.close();
}
